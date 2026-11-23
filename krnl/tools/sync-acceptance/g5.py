#!/usr/bin/env python3
"""Rehearse production G5 across the Mac and ROG. SSH only carries local control."""

import argparse
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime
import json
from pathlib import Path
import secrets
import shlex
import subprocess
import sys
import time
from types import SimpleNamespace

sys.dont_write_bytecode = True
from native_baseline import READBACK_INTERVAL, missing_content, populate
from release import ANSI, PULL_PATH, committed_paths, supplied_path_logs
from support import Failure


SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "rog-workstation"]
ROG_ROOT = Path("/mnt/rog-data/Media/krnl-build/m-g5")
PEER = Path(__file__).with_name("g5-peer.py")
PAGE = {"numItems": 20, "cursor": None}
SOURCES = {
    "setup": ("m-impsync3", "krnl-api/src/sync_control/enrollment.rs"),
    "join": ("m-impsync3", "krnl-api/src/sync_control/enrollment.rs"),
    "populated workspace enrollment": ("m-enroll", "krnl-api/src/sync_control/enrollment.rs:allowed_baseline_row"),
    "populated workspace replica": ("m-enroll", "krnl-api/src/sync_control/enrollment.rs"),
    "up to date": ("m-syncs4", "krnl-api/src/sync_control.rs:round and RoundProgress::state"),
    "final up to date": ("m-syncs4", "krnl-api/src/sync_control.rs:round and RoundProgress::state"),
    "signed app seed": ("m-impsync3", "krnl-api/src/sync_control.rs:refresh"),
    "peer hint": ("m-syncs4", "krnl-api/src/sync_control/enrollment.rs:237"),
    "bidirectional work": ("m-h2c", "krnl-api/src/sync_host.rs"),
    "pause and restart": ("m-syncs4", "krnl-api/src/sync_control.rs:round"),
    "small attachment": ("m-h2d", "krnl-api/src/sync_host/blobs.rs:pull_attachment"),
    "20 MiB attachment": ("m-h2d", "krnl-api/src/sync_host/blobs.rs:pull_attachment"),
    "100 MiB attachment": ("m-h2d", "krnl-api/src/sync_host/blobs.rs:pull_attachment"),
    "attachment backlog": ("m-h2d", "krnl-api/src/sync_host/blobs.rs:pull_attachment"),
    "500 edits": ("m-syncs4", "krnl-sync/src/profile.rs:seal_outbox"),
    "signed restart and burst evidence": ("m-syncs4", "krnl-api/src/sync_control.rs:round"),
    "framing": ("m-syncs4", "krnl-sync/src/net/framing.rs:selected_path"),
}


class CheckError(Exception):
    pass


class ObservationExpired(CheckError):
    pass


def require(condition, detail):
    if not condition:
        raise CheckError(detail)


def ssh(command, **options):
    return subprocess.run([*SSH, shlex.join(command)], check=True, **options)


def rog_cache_root():
    result = ssh(["python3", "-c", "from pathlib import Path; print(Path.home() / '.cache/m-g5')"],
                 capture_output=True, text=True, timeout=20)
    return Path(result.stdout.strip())


class Client:
    def __init__(self, side, folder, binary, relay, logs, startup_timeout=150, *, rog_helper=None):
        self.side = side
        self.folder = folder
        self.startup_timeout = startup_timeout
        command = [sys.executable, str(PEER), str(folder), str(binary), side, str(int(relay))]
        if side == "rog":
            ssh(["mkdir", "-m", "700", str(folder)], timeout=25)
            helper = rog_helper or folder.parent / "g5-peer.py"
            command = [*SSH, shlex.join(["python3", str(helper), str(folder), str(binary), side, str(int(relay))])]
        else:
            folder.mkdir(mode=0o700)
        with (logs / f"{side}-control.stderr.log").open("wb") as stderr:
            self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=stderr, text=True, bufsize=1)

    def request(self, command, **args):
        self.process.stdin.write(json.dumps({"command": command, "args": args}, allow_nan=False) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        require(line, f"{self.side} local control closed before {command}")
        answer = json.loads(line)
        if "error" in answer:
            raise CheckError(f"{self.side} {command}: {answer['error']}")
        return answer["value"]

    def close(self):
        if self.process.poll() is None:
            try:
                self.process.stdin.write('{"command":"end"}\n')
                self.process.stdin.flush()
            except BrokenPipeError:
                pass
        self.process.stdin.close()
        try:
            self.process.wait(timeout=35)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            self.process.wait(timeout=10)
        self.process.stdout.close()
        require(self.process.returncode == 0, f"{self.side} fixture teardown exited {self.process.returncode}")

    def start(self):
        self.request("start", timeout=self.startup_timeout)

    def restart(self):
        self.request("stop")
        self.start()

    def control(self, action, **args):
        # Enrollment creates and validates a new encrypted replica before returning.
        lifecycle = action in {"create", "invite", "accept", "pause"} or action.startswith("pair_")
        timeout = self.startup_timeout if lifecycle else 20
        start = time.monotonic()
        try:
            http, body = self.request("http", method="POST", path="/api/sync", timeout=timeout,
                                      body={"action": action, **args})
        except CheckError as error:
            raise CheckError(f"{self.side} POST /api/sync {action} after "
                             f"{time.monotonic() - start:.3f}s: {error}") from error
        if http != 200:
            raise CheckError(f"{self.side} POST /api/sync {action}: HTTP {http} {body.get('error', 'unknown')}")
        return body

    def batch(self, calls):
        http, body = self.request("http", method="POST", path="/api/rpc", body={"calls": calls})
        if http != 200:
            raise CheckError(f"{self.side} {calls[0]['path']}: HTTP {http} {body.get('error', 'unknown')}")
        results = body["results"]
        require(len(results) == len(calls), f"{self.side} RPC reply count changed")
        for call, reply in zip(calls, results):
            if reply.get("status") != "success":
                code = reply.get("errorData", {}).get("code", reply.get("code", "unknown"))
                raise CheckError(f"{self.side} {call['path']}: {code}")
        return [reply.get("value") for reply in results]

    def rpc(self, kind, path, **args):
        return self.batch([{"kind": kind, "path": path, "args": args}])[0]

    def status(self):
        return self.control("status")["status"]

    def snapshot_logs(self, logs):
        copied = []
        for name, contents in self.request("evidence").items():
            destination = logs / f"{self.side}-{name}"
            destination.write_text(contents)
            if name.endswith(".stderr.log"):
                copied.append(destination)
        return copied


def poll(label, timeout, sample, *, interval=0.25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = sample()
        if result:
            return result
        time.sleep(interval)
    raise ObservationExpired(f"{label} did not complete within {timeout:g}s")


def opted_in(core):
    status = core.status()
    require(status["state"] == "off" and status["address"] is None, f"{core.side} started before opt-in")
    core.control("opt_in")
    core.restart()
    require(core.status()["optedIn"], f"{core.side} lost its opt-in on restart")


def ready(core):
    return core.status()["state"] == "up_to_date"


def active(core):
    state = core.status()
    if not state["userId"] or not state["address"]:
        return False
    try:
        return core.rpc("query", "users:me")["_id"] == state["userId"]
    except CheckError as error:
        if "503 sync_profile_unavailable" in str(error):
            return False
        raise


def title(core, row):
    value = core.rpc("query", "issues:get", issueId=row)
    return value["issue"]["title"] if value else None


def make_issue(core, project, name):
    return core.rpc("mutation", "issues:create", projectId=project, title=name, status="todo", priority=2)["id"]


def joined(source, target, mode):
    if mode == "pair":
        offer = source.control("pair_offer")["offer"]
        request = target.control("pair_request", offer=offer, deviceName=target.side)["request"]
        challenge = source.control("pair_challenge", request=request)["challenge"]
        answer = target.control("pair_answer", challenge=challenge)
        match = source.control("pair_compare", answer=answer["answer"])["code"]
        require(answer["code"] == match, "the two fixture comparison codes differed")
        approval = source.control("pair_approve", code=match)["approval"]
        started = time.monotonic()
        target.control("pair_accept", approval=approval)
    else:
        invitation = source.control("invite")["invitation"]
        request = target.control("accept", invitation=invitation, deviceName=target.side,
                                 personName=f"G5 invited {target.side}")["request"]
        welcome = source.control("accept", request=request)["welcome"]
        started = time.monotonic()
        target.control("accept", welcome=welcome)
    return started


def network_path_logs(files, lan, tailscale):
    evidence = {"lan": [], "tailscale": [], "relay": []}
    for file in files:
        for line in file.read_text(errors="replace").splitlines():
            if "iroh::_events::path::selected" not in line:
                continue
            line = ANSI.sub("", line)
            chosen = line.partition(" network_path=")[2].partition(" prev_network_path=")[0]
            for label, addresses in (("lan", lan), ("tailscale", tailscale)):
                if any(f"{address}:" in chosen or f"[{address}]:" in chosen for address in addresses):
                    evidence[label].append(chosen)
            if "relay" in chosen.lower() or "https://" in chosen:
                evidence["relay"].append(chosen)
    return {label: sorted(set(paths)) for label, paths in evidence.items()}


class Scenario:
    def __init__(self, args, label, logs, source, target, mode, relay):
        self.args = args
        self.label = label
        self.logs = logs
        self.source = source
        self.target = target
        self.mode = mode
        self.relay = relay
        self.evidence_rows = {}
        self.result = {"head": args.head, "case": label, "source": source.side, "join": mode,
                       "build_profile": getattr(args, "build_profile", "dev"),
                       "network": "forced-relay" if relay else "native-auto",
                       "workloads": args.workload or ["app", "attachments", "restart", "burst"], "checks": []}
        self.relay_observation = getattr(args, "relay_observation_timeout", None) if relay else None
        if self.relay_observation:
            self.result["relay_observation_seconds"] = self.relay_observation

    def check(self, name, operation, *, elapsed=None):
        start = time.monotonic()
        result = {"check": name, "status": "pass"}
        try:
            result.update(operation() or {})
        except (CheckError, Failure, OSError, subprocess.SubprocessError, KeyError, ValueError) as error:
            expired = self.relay_observation and isinstance(error, ObservationExpired)
            result.update(status="unverified" if expired else "fail",
                          detail=str(error) if isinstance(error, (CheckError, Failure)) else type(error).__name__)
            if not expired:
                owner, source = SOURCES[name.split("/")[0]]
                with (self.args.logs.parent / "findings.txt").open("a") as log:
                    profile = getattr(self.args, "build_profile", "dev")
                    print(f"{self.args.head[:8]} | {profile} build | {self.label} | {name} | {result['detail']} | owner {owner} "
                          f"| suspect {source} | logs {self.logs}"
                          f"{' | NVMe profile' if getattr(self.args, 'rog_runtime', None) else ''}", file=log)
        result["elapsed_seconds"] = round(time.monotonic() - start if elapsed is None else elapsed, 3)
        self.result["checks"].append(result)
        print(f"{self.label} {result['status'].upper()} {name} {result.get('detail', '')}", flush=True)
        self.write()
        return result["status"] == "pass"

    def write(self):
        path = self.logs / "result.json"
        tmp = path.with_suffix(".next")
        tmp.write_text(json.dumps(self.result, indent=2) + "\n")
        tmp.replace(path)

    def observation_time(self, observed_ns, side):
        offset = self.result["clock_offset"]["rog_minus_mac_ms"] if side == "rog" else 0
        mac_ns = observed_ns - round(offset * 1_000_000)
        requested = self.result["admission_timing"]["accept_request_unix_ns"]
        returned = self.result["admission_timing"]["accept_reply_unix_ns"]
        return {"since_request_seconds": round((mac_ns - requested) / 1e9, 3),
                "since_reply_seconds": round((mac_ns - returned) / 1e9, 3)}

    def admission_samples(self, timeout=None):
        a, b = self.source, self.target
        timing = self.result["admission_timing"]
        events = timing.setdefault("observations", {})
        limit_seconds = self.args.timeout if timeout is None else timeout
        deadline = self.join_replied + limit_seconds
        states = {}
        pending = ("user", "project", "issue", "up_to_date")

        def record(name, sample, side):
            if name not in events and "at_unix_ns" in sample:
                event = self.observation_time(sample["at_unix_ns"], side)
                if event["since_reply_seconds"] <= limit_seconds:
                    events[name] = event

        with ThreadPoolExecutor(max_workers=1) as source_probe:
            while (left := deadline - time.monotonic()) > 0 and any(name not in events for name in pending):
                limit = max(0.05, min(2, left))
                source = source_probe.submit(a.request, "admission_sample", timeout=limit)
                samples = b.request("admission_sample", timeout=limit, workspace=self.workspace, issue=self.seed)
                local = source.result()["status"]
                remote = samples["status"]
                left_status, right_status = local.get("value") or {}, remote.get("value") or {}
                states = {a.side: left_status.get("state") or local.get("error"),
                          b.side: right_status.get("state") or remote.get("error")}
                me = samples["user"].get("value") or {}
                if me.get("_id") and me["_id"] == right_status.get("userId") and right_status.get("personId"):
                    matches = (me["_id"] == self.source_identity["userId"],
                               right_status["personId"] == self.source_identity["personId"])
                    if matches == (self.mode == "pair",) * 2:
                        record("user", samples["user"], b.side)
                directory = samples["project"].get("value") or {}
                if any(row["project"]["_id"] == self.project for row in directory.get("projects", [])):
                    record("project", samples["project"], b.side)
                item = (samples["issue"].get("value") or {}).get("issue") or {}
                if item.get("_id") == self.seed and item.get("title") == "G5 pre-enrollment seed":
                    record("issue", samples["issue"], b.side)
                if all(state == "up_to_date" for state in states.values()):
                    events_at = [self.observation_time(sample["at_unix_ns"], core.side)
                                 for core, sample in ((a, local), (b, remote))]
                    event = max(events_at, key=lambda value: value["since_reply_seconds"])
                    if "up_to_date" not in events and event["since_reply_seconds"] <= limit_seconds:
                        events["up_to_date"] = event
                if any(name not in events for name in pending):
                    time.sleep(min(0.25, max(0, deadline - time.monotonic())))
        timing["last_states"] = states
        first = [events[name] for name in ("user", "project", "issue") if name in events]
        timing["first_successful_app_read"] = min(first, key=lambda value: value["since_reply_seconds"]) if first else None

    def first_receiving_pull(self, files):
        timing = self.result.get("admission_timing")
        if not timing:
            return
        found = []
        for file in files:
            if not file.name.startswith(f"{self.target.side}-"):
                continue
            for line in file.read_text(errors="replace").splitlines():
                line = ANSI.sub("", line)
                match = PULL_PATH.search(line)
                if not match or int(match[3]) == 0:
                    continue
                try:
                    stamp = datetime.fromisoformat(line.split()[0].replace("Z", "+00:00"))
                except ValueError:
                    continue
                event = self.observation_time(round(stamp.timestamp() * 1e9), self.target.side)
                if event["since_request_seconds"] >= 0:
                    found.append({**event, "path": match[2], "committed": int(match[3])})
        timing["first_positive_pull"] = min(found, key=lambda value: value["since_request_seconds"]) if found else None
        self.write()

    def exercise(self):
        a, b, timeout = self.source, self.target, self.args.timeout
        workloads = self.result["workloads"]
        populated = "pre-existing" in workloads

        def read(core, kind, path, **arguments):
            try:
                return core.rpc(kind, path, **arguments)
            except CheckError as error:
                if kind in ("query", "action") and str(error).endswith((": not_found", ": forbidden")):
                    return None
                raise

        def checkin(key, name):
            code, body = a.request("http", method="POST", path="/api/agent",
                                   headers={"Authorization": f"Bearer {key}"},
                                   body={"agent": name, "action": "checkin", "args": {}})
            require(code == 200 and "error" not in body, f"fixture agent check-in returned HTTP {code}")

        def prepare_baseline():
            self.baseline = populate(
                a.rpc, self.workspace, self.project, checkin,
                lambda doc, size, marker: a.request("upload", doc=doc, size=size, marker=marker,
                                                    timeout=self.args.blob_timeout),
                timeout=timeout,
            )
            missing = missing_content(a.rpc, lambda storage: a.request("download", storage=storage), self.baseline)
            require(not missing, f"source could not read its populated workspace before enrollment: {missing}")
            (self.logs / "pre-existing-workspace.json").write_text(json.dumps(self.baseline, indent=2) + "\n")

        def enroll():
            a.control("create", workspaceId=self.workspace, deviceName=a.side)
            self.source_identity = poll("source signed app readiness before admission", timeout,
                                        lambda: a.status() if active(a) else None)

        def setup():
            for core in (a, b):
                core.start()
            a.rpc("mutation", "users:ensure", name=f"G5 owner {a.side}")
            self.workspace = a.rpc("mutation", "workspaces:create", name="G5 network rehearsal")
            self.project = a.rpc("mutation", "projects:create", workspaceId=self.workspace, name="G5 fixture")
            self.seed = make_issue(a, self.project, "G5 pre-enrollment seed")
            if populated:
                prepare_baseline()
            for core in (a, b):
                opted_in(core)
            if not populated:
                enroll()

        def join():
            self.join_started = joined(a, b, self.mode)
            self.join_replied = time.monotonic()
            reply_wall = time.time_ns()
            elapsed = self.join_replied - self.join_started
            self.result["admission_timing"] = {"accept_request_unix_ns": reply_wall - round(elapsed * 1e9),
                                                "accept_reply_unix_ns": reply_wall}
            return {"control_seconds": round(elapsed, 3)}

        def up_to_date():
            observed = self.result["admission_timing"]
            event = observed["observations"].get("up_to_date")
            if not event:
                raise ObservationExpired(f"both peers up to date after join did not complete within {timeout:g}s; "
                                         f"last states {observed['last_states']}")
            return {"up_to_date_seconds": event["since_request_seconds"]}

        def seed(limit):
            events = self.result["admission_timing"]["observations"]
            missing = [name for name in ("user", "project", "issue") if name not in events]
            if missing:
                raise ObservationExpired(f"receiver did not read the signed {' / '.join(missing)} within {limit:g}s after accept")
            return {"seed_read_seconds_from_accept": events["issue"]["since_request_seconds"]}

        if not self.check("setup", setup):
            return
        if populated and not self.check("populated workspace enrollment", enroll):
            return
        if not self.check("join", join):
            return
        self.admission_samples()
        events = self.result["admission_timing"]["observations"]
        status_elapsed = events.get("up_to_date", {}).get("since_reply_seconds", timeout)
        seed_elapsed = max(events.get(name, {}).get("since_reply_seconds", timeout)
                           for name in ("user", "project", "issue"))
        self.check("up to date", up_to_date, elapsed=status_elapsed)
        if populated:
            self.check("signed app seed", lambda: seed(timeout), elapsed=seed_elapsed)

            def replica():
                missing = []

                def read_all():
                    missing[:] = [
                        f"{core.side}: {item}"
                        for core in (a, b)
                        for item in missing_content(
                            lambda kind, path, **arguments: read(core, kind, path, **arguments),
                            lambda storage: core.request("download", storage=storage),
                            self.baseline,
                        )
                    ]
                    return not missing

                try:
                    poll("both devices to read the populated workspace after enrollment", timeout, read_all,
                         interval=READBACK_INTERVAL)
                except CheckError as error:
                    raise CheckError(f"{error}. Missing pre-enrollment content: {missing}") from error
                attachments = self.baseline["attachments"]
                return {"content_checks": len(self.baseline["probes"]) + len(attachments),
                        "attachments": attachments}

            self.check("populated workspace replica", replica)
            return
        if not self.check("signed app seed", lambda: seed(timeout), elapsed=seed_elapsed):
            extra = getattr(self.args, "late_seed_timeout", 0)
            if not extra or not set(workloads).intersection(
                ("burst", "attachments", "large", "max-attachment", "attachment-backlog")
            ):
                return
            self.result["admission_timing"]["late_seed_extra_seconds"] = extra
            self.admission_samples(timeout + extra)

            late_elapsed = max(events.get(name, {}).get("since_reply_seconds", timeout + extra)
                               for name in ("user", "project", "issue"))
            if not self.check("signed app seed/late burst setup", lambda: seed(timeout + extra), elapsed=late_elapsed):
                return
        for sender, receiver in ((a, b), (b, a)):
            direction = f"{sender.side}-to-{receiver.side}"
            if "app" in workloads:
                self.check(f"bidirectional work/{direction}", lambda: self.app_work(sender, receiver))
            if "attachments" in workloads:
                self.check(f"small attachment/{direction}", lambda: self.attachment(sender, receiver, 32 * 1024))
        if "attachments" in workloads or "large" in workloads:
            self.check(f"20 MiB attachment/{a.side}-to-{b.side}", lambda: self.attachment(a, b, 20 * 1024 * 1024))
        if "max-attachment" in workloads:
            self.check(f"100 MiB attachment/{a.side}-to-{b.side}", lambda: self.attachment(a, b, 100 * 1024 * 1024))
        if "attachment-backlog" in workloads:
            self.check(f"attachment backlog/{a.side}-to-{b.side}", lambda: self.attachment_backlog(a, b))
        if "restart" in workloads:
            self.check("pause and restart", self.pause_and_restart)
        if "burst" in workloads:
            self.check(f"500 edits/{a.side}-to-{b.side}", lambda: self.burst(a, b))
            if getattr(self.args, "burst_both_ways", False):
                self.check(f"500 edits/{b.side}-to-{a.side}", lambda: self.burst(b, a))
        if getattr(self.args, "verify_drained_status", False):
            self.check("final up to date", self.final_readiness)

    def final_readiness(self):
        def drained():
            states = {}
            for core in (self.source, self.target):
                status = core.status()
                states[core.side] = {"state": status["state"], "attachments": status.get("attachments")}
            self.result["final_readiness"] = states
            return all(state["state"] == "up_to_date" and (state["attachments"] or {}).get("pendingFiles") == 0
                       for state in states.values())

        try:
            poll("both peers up to date with zero pending files", self.args.timeout, drained,
                 interval=READBACK_INTERVAL)
        except ObservationExpired as error:
            raise ObservationExpired(f"{error}; final states {self.result.get('final_readiness', {})}") from error

    def app_work(self, sender, receiver):
        timeout = self.args.timeout
        marker = f"G5 authored by {sender.side}"
        issue = make_issue(sender, self.project, marker)
        updated = marker + " edited"
        sender.rpc("mutation", "issues:update", issueId=issue, title=updated)
        comment = marker + " comment"
        sender.rpc("mutation", "issues:comment", issueId=issue, body=comment)
        database = sender.rpc("mutation", "databases:create", workspaceId=self.workspace, projectId=self.project,
                              name=marker, properties=[{"id": "title", "name": "Name", "type": "title"}])
        row = sender.rpc("mutation", "databases:rowsAdd", databaseId=database, rows=[{"title": marker}])["ids"][0]

        def reader():
            try:
                value = receiver.rpc("query", "databases:row", databaseId=database, rowId=row)
            except CheckError as error:
                if str(error).endswith(": not_found"):
                    return False
                raise
            return value and value["_id"] == row and value["values"]["title"] == marker

        # Let these writes catch up together before checking each projection.
        poll("ordinary edit on receiver", timeout, lambda: title(receiver, issue) == updated)
        poll("comment on receiver", timeout, lambda: any(
            item["entry"].get("body") == comment
            for item in receiver.rpc("query", "issues:activity", issueId=issue, paginationOpts=PAGE)["page"]
        ))
        poll("database row on receiver", timeout, reader)

    def pause_and_restart(self):
        a, b, timeout = self.source, self.target, self.args.timeout
        try:
            a.control("pause", paused=True)
            require(a.status()["address"] is None, "paused source still advertised a sync endpoint")
            left = make_issue(a, self.project, "G5 paused source write")
            right = make_issue(b, self.project, "G5 paused receiver write")
            self.evidence_rows.update(paused_source=(left, "G5 paused source write"),
                                      paused_receiver=(right, "G5 paused receiver write"))
            require(title(b, left) is None and title(a, right) is None, "a paused peer received the partition marker")
            b.restart()
        finally:
            a.control("pause", paused=False)
        try:
            poll("both authenticated app routes after the receiver restart and source resume",
                 self.args.startup_timeout, lambda: active(a) and active(b))
            poll("source pause write reaches receiver", timeout, lambda: title(b, left) == "G5 paused source write")
            poll("receiver pause write reaches source", timeout, lambda: title(a, right) == "G5 paused receiver write")
        finally:
            a.restart()
            poll("both authenticated app routes after the source restart",
                 self.args.startup_timeout, lambda: active(a) and active(b))
        poll("both devices up to date after both restarts", timeout, lambda: ready(a) and ready(b))
        require(title(b, left) == "G5 paused source write" and title(a, right) == "G5 paused receiver write",
                "a partition marker was lost after restart")

    def attachment(self, sender, receiver, size):
        window = self.args.blob_timeout
        large_window = getattr(self.args, "large_blob_timeout", None)
        if size > 32 * 1024 and large_window is not None:
            window = large_window
        marker = f"{sender.side}-{size}"
        title_ = f"G5 attachment {marker}"
        doc = sender.rpc("mutation", "docs:create", workspaceId=self.workspace, projectId=self.project, title=title_)

        def page():
            value = receiver.rpc("query", "docs:get", docId=doc)
            return value and value["doc"]["title"] == title_

        upload = time.monotonic()
        result = sender.request("upload", doc=doc, size=size, marker=marker, timeout=window)
        storage = result["file"]
        begin = time.monotonic()
        expected = {"ready": True, "size": size, "sha256": result["sha256"]}
        require(sender.request("download", storage=storage) == expected, "source did not read its exact uploaded bytes")
        receipts = self.result.setdefault("source_uploads", [])
        receipts.append({"source": sender.side, "destination": receiver.side, "bytes": size,
                         "sha256": result["sha256"], "upload_seconds": round(begin - upload, 3)})
        window = max(window, self.relay_observation or 0)
        deadline = begin + window
        last = None
        while time.monotonic() < deadline:
            last = receiver.request("download", storage=storage)
            observed = time.monotonic()
            if last.get("ready") and observed <= deadline:
                require(last == expected, "attachment bytes differed at the receiving host")
                require(page(), "the receiving host read bytes without their attachment page")
                return {"bytes": size, "sha256": result["sha256"],
                        "receipt_to_digest_seconds": round(observed - begin, 3)}
            time.sleep(0.5)
        raise ObservationExpired(f"{receiver.side} filesAccess:read/get did not yield {size} exact bytes "
                                 f"within {window:g}s after source finish; last {last}")

    def attachment_backlog(self, sender, receiver):
        name = f"G5 attachment backlog {sender.side}"
        doc = sender.rpc("mutation", "docs:create", workspaceId=self.workspace, projectId=self.project, title=name)
        database = sender.rpc("mutation", "databases:create", workspaceId=self.workspace, projectId=self.project,
                              name=name, properties=[{"id": "title", "name": "Name", "type": "title"}])
        row = sender.rpc("mutation", "databases:rowsAdd", databaseId=database, rows=[{"title": name}])["ids"][0]

        def title_here():
            try:
                projected = receiver.rpc("query", "databases:row", databaseId=database, rowId=row)
            except CheckError as error:
                if str(error).endswith(": not_found"):
                    return None
                raise
            return projected and projected["values"]["title"]

        poll("backlog row baseline", self.args.timeout, lambda: title_here() == name)
        sizes_kib = (100, 256, 512, 1024, 2048, 5120)
        manifest_path = self.logs / f"{sender.side}-attachment-backlog.json"
        upload_timeout = self.args.large_blob_timeout or self.args.blob_timeout
        files = []
        receiver.control("pause", paused=True)
        queued = time.monotonic()
        try:
            require(receiver.status()["address"] is None, "backlog receiver advertised a paused endpoint")
            for index in range(300):
                size = sizes_kib[index % len(sizes_kib)] * 1024
                receipt = sender.request("upload", doc=doc, size=size, marker=f"{sender.side}-backlog-{index:03}",
                                         timeout=upload_timeout)
                files.append(receipt)
            require(len({receipt["file"] for receipt in files}) == len(files), "duplicate backlog storage IDs")
            require(not receiver.request("download", storage=files[-1]["file"]).get("ready"),
                    "the paused peer read the final file before the backlog started")
            queue_seconds = time.monotonic() - queued
        finally:
            manifest_path.write_text(json.dumps(files, indent=2) + "\n")
            receiver.control("pause", paused=False)

        marker = name + " concurrent row edit"
        sender.rpc("mutation", "databases:rowsUpdate", databaseId=database, batchId=doc,
                   edits=[{"rowId": row, "values": {"title": marker}}])
        started = time.monotonic()
        deadline = started + self.args.backlog_timeout
        pending = deque(files)
        row_receipt = None
        while pending and time.monotonic() < deadline:
            if row_receipt is None and title_here() == marker:
                row_receipt = {"row_seconds": round(time.monotonic() - started, 3),
                               "files_pending_at_row": len(pending)}
            for _ in range(min(16, len(pending))):
                if time.monotonic() >= deadline:
                    break
                expected = pending.popleft()
                digest = receiver.request("download", storage=expected["file"])
                if digest.get("ready") and time.monotonic() <= deadline:
                    require(digest == {"ready": True, "size": expected["size"], "sha256": expected["sha256"]},
                            f"backlog file {expected['file']} did not match its exact source bytes")
                else:
                    pending.append(expected)
                    if row_receipt is not None and (digest.get("ready") is False or digest.get("http") == 404):
                        row_receipt.setdefault("file_not_ready_after_row", expected["file"])
            if pending:
                # A sample makes at most 17 RPCs, including the concurrent row read.
                time.sleep(READBACK_INTERVAL)
        evidence = {"files": len(files), "bytes": sum(receipt["size"] for receipt in files),
                    "verified_files": len(files) - len(pending), "queue_seconds": round(queue_seconds, 3),
                    "receive_seconds": round(time.monotonic() - started, 3), "manifest": str(manifest_path),
                    **(row_receipt or {})}
        self.result["attachment_backlog"] = evidence
        require(not pending, f"{len(pending)} attachments remained after {self.args.backlog_timeout:g}s")
        require(row_receipt and row_receipt["row_seconds"] <= self.args.timeout,
                f"the concurrent row missed its {self.args.timeout:g}s window before the attachment backlog drained")
        require("file_not_ready_after_row" in row_receipt,
                "no attachment was independently observed still unavailable after the concurrent row arrived")
        return evidence

    def burst(self, sender, receiver):
        row = make_issue(sender, self.project, "G5 burst baseline")
        self.evidence_rows["burst"] = (row, "G5 edit 500")
        poll("burst baseline on receiver", self.args.timeout, lambda: title(receiver, row) == "G5 burst baseline")
        begin = time.monotonic()
        for start in range(1, 500, 16):
            sender.batch([
                {"kind": "mutation", "path": "issues:update",
                 "args": {"issueId": row, "title": f"G5 edit {i:03}"}}
                for i in range(start, min(start + 16, 500))
            ])
        # The RPC batch returns results in request order while its writes run concurrently.
        sender.rpc("mutation", "issues:update", issueId=row, title="G5 edit 500")
        submit = time.monotonic()
        direction = f"{sender.side}-to-{receiver.side}"
        last_source_title = title(sender, row)
        measurement = {"edits": 500, "submit_seconds": round(submit - begin, 3),
                       "last_source_title": last_source_title}
        self.result.setdefault("burst_timings", {})[direction] = measurement
        require(last_source_title == "G5 edit 500",
                f"source acknowledged all 500 edits but read back {last_source_title!r} after "
                f"{measurement['submit_seconds']:.3f}s of submissions")
        try:
            poll("500th edit at the receiver", self.args.timeout, lambda: title(receiver, row) == "G5 edit 500")
        except ObservationExpired as error:
            raise ObservationExpired(f"{error}; receiver last title {title(receiver, row)!r}; "
                                     f"500 commits submitted in {submit - begin:.3f}s") from error
        measurement["receiver_seconds"] = round(time.monotonic() - submit, 3)
        self.result["burst_timing"] = measurement
        poll("both peers up to date after the burst", self.args.timeout, lambda: ready(sender) and ready(receiver))
        return {**measurement, "after_last_commit_seconds": round(time.monotonic() - submit, 3)}

    def signed_restart_evidence(self):
        states = {}
        expected_titles = {name: expected for name, (_, expected) in self.evidence_rows.items()}
        self.result["signed_restart_evidence"] = states
        for core in (self.source, self.target):
            status = core.status()
            reads = {name: title(core, row) for name, (row, _) in self.evidence_rows.items()}
            states[core.side] = {"state": status["state"], "attachments": status.get("attachments"),
                                 "reads": reads, "heads": core.request("profile_state")["heads"]}
        source, target = (states[core.side] for core in (self.source, self.target))
        require(set(expected_titles) == {"paused_source", "paused_receiver", "burst"},
                "the row-only run did not reach both paused writes and the burst")
        require(source["reads"] == target["reads"] == expected_titles, "final ordinary readbacks differed")
        require(all(state["state"] == "up_to_date" and (state["attachments"] or {}).get("pendingFiles") == 0
                    for state in states.values()), "row-only peers did not finish up to date with zero pending files")
        require(source["heads"] and source["heads"] == target["heads"] and not any(h[-1] for h in source["heads"]),
                "final accepted heads differ or contain a fork")
        return {"identical_heads": len(source["heads"])}


def run_case(args, run_root, label, source_side, mode, relay):
    logs = args.logs / label
    logs.mkdir()
    scratch = args.scratch / label
    scratch.mkdir(mode=0o700)
    with ExitStack() as stack:
        mac = Client("mac", scratch / "mac", args.mac_core, relay, logs, args.startup_timeout)
        stack.callback(mac.close)
        rog_runtime = getattr(args, "rog_runtime", None)
        helper = rog_runtime / "g5-peer.py" if rog_runtime else None
        rog = Client("rog", run_root / label, args.rog_core, relay, logs, args.startup_timeout, rog_helper=helper)
        stack.callback(rog.close)
        a, b = (mac, rog) if source_side == "mac" else (rog, mac)
        scenario = Scenario(args, label, logs, a, b, mode, relay)
        samples = []
        for _ in range(5):
            before = time.time_ns()
            remote = rog.request("clock")
            after = time.time_ns()
            samples.append({
                "rog_minus_mac_ms": round((remote - (before + after) / 2) / 1e6, 3),
                "uncertainty_ms": round((after - before) / 2e6, 3),
            })
        scenario.result["clock_offset"] = min(samples, key=lambda sample: sample["uncertainty_ms"])
        scenario.exercise()
        if getattr(args, "signed_profile_evidence", False):
            scenario.check("signed restart and burst evidence", scenario.signed_restart_evidence)
        for client in (mac, rog):
            client.request("stop")
        mac_files = mac.snapshot_logs(logs)
        rog_files = rog.snapshot_logs(logs)
        scenario.result["committing_pulls"] = {
            "mac": dict(committed_paths(mac_files)), "rog": dict(committed_paths(rog_files)),
        }
        scenario.result["selected_paths"] = network_path_logs(mac_files + rog_files, args.lan, args.tailscale)
        scenario.first_receiving_pull(mac_files + rog_files)

        def framing():
            files = mac_files + rog_files
            counts = committed_paths(files, completed_only=True)
            path = "relay" if relay else "direct"
            require(counts[path] > 0, f"no completed pull committed on {path}; actual {dict(counts)}")
            require(not relay or not committed_paths(files)["direct"], "forced relay contained a committing direct pull")
            return {"path": path, "committing_pulls": counts[path]}

        populated = "pre-existing" in scenario.result["workloads"]
        joined = any(check["check"] == "join" and check["status"] == "pass" for check in scenario.result["checks"])
        if not populated or joined:
            scenario.check("framing", framing)
        return scenario.result, mac_files + rog_files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mac-core", required=True, type=Path)
    parser.add_argument("--rog-core", required=True, type=Path)
    parser.add_argument("--head", required=True)
    parser.add_argument("--build-profile", choices=("dev", "release"), default="dev",
                        help="Cargo profile recorded alongside the supplied binary receipts")
    parser.add_argument("--scratch", required=True, type=Path)
    parser.add_argument("--logs", required=True, type=Path)
    parser.add_argument("--lan", nargs="+", default=["192.168.1.140", "192.168.1.86"])
    parser.add_argument("--tailscale", nargs="+", default=["100.80.52.85", "100.104.83.65"])
    parser.add_argument("--timeout", type=float, default=90)
    parser.add_argument("--relay-observation-timeout", type=float,
                        help="Longer forced-relay correctness window. Expiry is unverified, not a speed failure.")
    parser.add_argument("--verify-drained-status", action="store_true",
                        help="Record both final statuses and require zero pending files after all workloads.")
    parser.add_argument("--late-seed-timeout", type=float, default=0,
                        help="Extra seed wait before a burst, after retaining the original timeout result")
    parser.add_argument("--burst-both-ways", action="store_true",
                        help="Run a separate 500-edit burst from each device of the same pair")
    parser.add_argument("--blob-timeout", type=float, default=60)
    parser.add_argument("--large-blob-timeout", type=float, help="Use a separate upload and receive window for large files")
    parser.add_argument("--backlog-timeout", type=float, default=1800, help="Receive window for the 300-file backlog")
    parser.add_argument("--startup-timeout", type=float, default=150)
    parser.add_argument("--mode", action="append", choices=("direct", "relay"))
    parser.add_argument("--source", action="append", choices=("mac", "rog"))
    parser.add_argument("--admission", action="append", choices=("pair", "invite"))
    parser.add_argument("--workload", action="append",
                        choices=("onboarding", "app", "attachments", "large", "max-attachment", "attachment-backlog",
                                 "restart", "burst", "pre-existing"),
                        help="Recheck only the selected workload after full native enrollment. Repeatable.")
    parser.add_argument("--include-pre-existing", action="store_true",
                        help="Append the direct Mac pair for a workspace populated before opt-in")
    parser.add_argument("--signed-profile-evidence", action="store_true",
                        help="Check final signed heads and zero pending files in a restart plus burst run")
    parser.add_argument("--skip-case", action="append", default=[],
                        choices=[f"{mode}-{source}-{admission}"
                                 for mode in ("direct", "relay") for source in ("mac", "rog")
                                 for admission in ("pair", "invite")] + ["direct-mac-populated-pair"])
    args = parser.parse_args()
    if args.signed_profile_evidence and (set(args.workload or ()) != {"restart", "burst"} or args.include_pre_existing):
        parser.error("--signed-profile-evidence requires exactly --workload restart --workload burst")
    deadlines = (args.timeout, args.blob_timeout, args.startup_timeout, args.backlog_timeout)
    if args.large_blob_timeout is not None:
        deadlines += (args.large_blob_timeout,)
    if args.relay_observation_timeout is not None:
        deadlines += (args.relay_observation_timeout,)
    if any(not 0 < limit < float("inf") for limit in deadlines) or not 0 <= args.late_seed_timeout < float("inf"):
        parser.error("timeouts must be finite and positive, with zero allowed for the extra seed wait")
    args.mac_core = args.mac_core.resolve(strict=True)
    rog_cache = rog_cache_root()
    if rog_cache / "bin" not in args.rog_core.parents or ".." in args.rog_core.parts:
        parser.error("ROG binary must be staged under ~/.cache/m-g5/bin")
    if args.signed_profile_evidence:
        if not args.mac_core.with_name("profile-probe").is_file():
            parser.error("the Mac core needs an adjacent read-only profile-probe")
        ssh(["test", "-x", str(args.rog_core.with_name("profile-probe"))], timeout=20)
    args.scratch = args.scratch.resolve()
    args.logs = args.logs.resolve()
    stamp = time.strftime("g5-%Y%m%dT%H%M%S", time.gmtime()) + "-" + secrets.token_hex(2)
    args.scratch = args.scratch / stamp
    args.logs.mkdir(parents=True, exist_ok=True)
    results = args.logs / "latest.json"
    args.logs = args.logs / stamp
    args.scratch.mkdir(parents=True, mode=0o700)
    args.logs.mkdir(mode=0o700)
    rog_root = ROG_ROOT / stamp
    args.rog_runtime = rog_cache / stamp
    ssh(["mkdir", "-p", str(ROG_ROOT)], timeout=25)
    ssh(["mkdir", "-m", "700", str(rog_root), str(args.rog_runtime)], timeout=25)
    filesystems = ssh(["df", "-Th", str(args.rog_runtime), str(rog_root)],
                      capture_output=True, text=True, timeout=20)
    (args.logs / "rog-filesystems.txt").write_text(filesystems.stdout)
    profile_device = filesystems.stdout.splitlines()[1].split()[0]
    require(profile_device.startswith("/dev/nvme"), f"ROG profile directory is on {profile_device}")
    helpers = (PEER, PEER.with_name("profile_state.py")) if args.signed_profile_evidence else (PEER,)
    for helper in helpers:
        # The helper and profiles use the NVMe runtime. Redirected core traces stay on the log volume.
        target = shlex.quote(str(args.rog_runtime / helper.name))
        with helper.open("rb") as source:
            subprocess.run([*SSH, f"umask 077; cat > {target}"], stdin=source, check=True, timeout=25)
    rows, paths = [], {"direct": [], "relay": []}
    plans = [(network, source, admission, f"{network}-{source}-{admission}", args.workload)
             for network in args.mode or ("direct", "relay")
             for source in args.source or ("mac", "rog")
             for admission in args.admission or ("pair", "invite")]
    if args.include_pre_existing:
        plans.append(("direct", "mac", "pair", "direct-mac-populated-pair", ["pre-existing"]))
    for network, source, admission, label, workload in plans:
        if label in args.skip_case:
            continue
        case_args = SimpleNamespace(**vars(args))
        case_args.workload = workload
        if network == "relay" and case_args.relay_observation_timeout is not None:
            case_args.timeout = max(case_args.timeout, case_args.relay_observation_timeout)
            case_args.late_seed_timeout = 0
        try:
            result, logs = run_case(case_args, rog_root, label, source, admission, network == "relay")
        except (CheckError, OSError, subprocess.SubprocessError, ValueError) as error:
            detail = str(error) if isinstance(error, CheckError) else type(error).__name__
            print(f"{label} FAIL fixture setup or teardown {detail}", flush=True)
            result = {"head": args.head, "case": label, "source": source, "join": admission,
                      "build_profile": args.build_profile,
                      "checks": [{"check": "fixture setup or teardown", "status": "fail", "detail": detail}]}
            logs = []
        rows.append(result)
        paths[network].extend(logs)
        temp = results.with_suffix(".next")
        temp.write_text(json.dumps({
            "head": args.head, "build_profile": args.build_profile, "run": stamp, "cases": rows,
            "rog_profile_root": str(args.rog_runtime), "rog_profile_device": profile_device,
        }, indent=2) + "\n")
        temp.replace(results)
        if logs:
            profile = args.scratch / label / "mac" / "profile"
            for database in (profile / "krnl.db", profile / "krnl.db.sync" / "sync.db"):
                for suffix in ("", "-wal", "-shm"):
                    database.with_name(database.name + suffix).unlink(missing_ok=True)
    if all(paths.values()):
        try:
            gate = supplied_path_logs(SimpleNamespace(args=SimpleNamespace(
                direct_path_log=paths["direct"], relay_path_log=paths["relay"])))
        except AssertionError as error:
            gate = f"FAIL {error}"
        (args.logs / "release-path-check.txt").write_text(gate + "\n")
        print(gate, flush=True)
    return int(not rows or any(check["status"] != "pass" for row in rows for check in row["checks"]))


if __name__ == "__main__":
    sys.exit(main())
