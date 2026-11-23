#!/usr/bin/env python3
"""Measure release cores with synthetic workspaces and native Iroh networking.

Use fresh --profiles and --logs directories. Query a read-only SQLCipher
--probe built with build-profile-probe.sh TARGET PROBE release. For a log
of the preset size, pass the release krnl-sync example as --history-helper.
Keep profiles on APFS or the Linux NVMe. JSON lines survive a failed phase.
"""

import argparse
import csv
import contextlib
from dataclasses import dataclass
import hashlib
import http.client
import json
import os
from pathlib import Path
from queue import Queue
import runpy
import secrets
import signal
import struct
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
TOOLS = Path(__file__).resolve().parent
lifecycle = runpy.run_path(str(TOOLS / "sync-lifecycle-acceptance.py"))
Core = lifecycle["NativeCore"]
control = lifecycle["control"]
drain = lifecycle["h1"]["_drain_stdout"]
sys.path.insert(0, str(TOOLS / "sync-acceptance"))
from profile_state import ProfileState, sync_key


@dataclass(frozen=True)
class Size:
    issues: int
    comments: int
    pages: int
    rows: int
    files: int
    file_bytes: int
    controls: int
    week_edits: int


# Three databases, two versions per page, and one issue edit per week_edits.
SIZES = {
    "month": Size(1000, 1000, 500, 50, 200, 500_000_000, 10_000, 200),
    "year": Size(10_000, 10_000, 5000, 500, 500, 1_000_000_000, 100_000, 1000),
    "upper": Size(50_000, 50_000, 20_000, 2000, 2000, 5_000_000_000, 500_000, 2500),
}
SMOKE = Size(8, 8, 4, 3, 2, 65_536, 128, 4)


class SeedRpcError(RuntimeError):
    def __init__(self, path, result):
        self.code = result.get("errorData", {}).get("code")
        super().__init__(f"{path}: {result}")


class ScaleCore(Core):
    def __init__(self, name, args):
        super().__init__(name, args.profiles / name, args.core, args.timeout)
        self.device_root = secrets.token_hex(32)
        self.logs = args.logs
        self.fsync_probe = args.fsync_probe

    @property
    def log(self):
        return self.logs / f"{self.name}-{self.generation}.stderr.log"

    @property
    def sync_db(self):
        return self.db.with_suffix(".db.sync") / "sync.db"

    @property
    def network_counters(self):
        return self.logs / f"{self.name}-{self.generation}.network-counters"

    def start(self):
        self.generation += 1
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.profile.mkdir(exist_ok=True)
        command = [self._binary, "--db", self.db, "--key-hex", self._key, "--device-root-hex", self.device_root,
                   "--port", "0", "--name", f"Scale {self.name}", "--email", f"{self.name}@example.test"]
        # A local seeder can submit a year's mutations inside one rate-limit window.
        env = {"PATH": os.defpath, "HOME": str(self.profile), "TMPDIR": str(self.profile),
               "KRNL_SYNC_ROLLOUT": "1", "ATLAS_RPC_LIMIT": "1000000", "RUST_LOG": "warn"}
        if self.fsync_probe:
            library_variable = "DYLD_INSERT_LIBRARIES" if sys.platform == "darwin" else "LD_PRELOAD"
            env[library_variable] = str(self.fsync_probe)
            if sys.platform.startswith("linux"):
                self.network_counters.write_bytes(bytes(16))
                env["KRNL_SCALE_NET_COUNTERS"] = str(self.network_counters)
        startup = Queue(maxsize=1)
        started = time.monotonic()
        with self.log.open("wb") as log:
            self._process = subprocess.Popen(command, cwd=self.directory, env=env, stdin=subprocess.DEVNULL,
                                             stdout=subprocess.PIPE, stderr=log)
        self._reader = threading.Thread(target=drain, args=(self._process.stdout, startup), daemon=True)
        self._reader.start()
        self._ready(startup)
        return round(time.monotonic() - started, 4)

    def restart(self, killed=False):
        if killed:
            self._process.kill()
        self._stop()
        return self.start()

    def stop(self):
        self._stop()

    def request(self, method, path, body=None, **options):
        try:
            return super().request(method, path, body, **options)
        except (lifecycle["HarnessError"], TimeoutError) as error:
            if path == "/api/sync" and isinstance(body, dict):
                raise RuntimeError(f"{self.name} {body.get('action')}: {error}") from error
            raise

    def batch(self, kind, path, items):
        calls = [{"kind": kind, "path": path, "args": item} for item in items]
        results = self.request("POST", "/api/rpc", {"calls": calls})["results"]
        if len(results) != len(calls):
            raise RuntimeError(f"{path}: response omitted calls")
        for result in results:
            if result["status"] != "success":
                raise SeedRpcError(path, result)
        return [result["value"] for result in results]

    def upload(self, page, index, size):
        content = hashlib.shake_256(f"scale-{index}".encode()).digest(size)
        started = self.request("POST", "/api/attachments/start", {
            "docId": page, "name": f"scale-{index}.bin", "contentType": "application/octet-stream", "size": size,
            "sha256": hashlib.sha256(content).hexdigest(),
        })
        route = "/api/attachments/" + started["uploadId"]
        chunk = started["chunkBytes"]
        headers = {"Authorization": f"Bearer {self._token}", "X-Atlas-Upload-Key": started["uploadKey"],
                   "Content-Type": "application/octet-stream"}
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=self._timeout)
        try:
            requests = [("PUT", f"/chunk/{n // chunk}", content[n:n + chunk]) for n in range(0, size, chunk)]
            for method, suffix, body in [*requests, ("POST", "/finish", b"")]:
                connection.request(method, route + suffix, body, headers)
                with connection.getresponse() as reply:
                    result = json.loads(reply.read())
                    if reply.status != 200:
                        raise RuntimeError(f"attachment {index} {suffix}: HTTP {reply.status} {result}")
        finally:
            connection.close()


def series(items, batch_size=16):
    page = []
    for item in items:
        page.append(item)
        if len(page) == batch_size:
            yield page
            page = []
    if page:
        yield page


def status(core):
    data = control(core, "status")["status"]
    return data["state"]


def opt_in(core):
    control(core, "opt_in")
    core.restart()


def enroll_source(core, workspace, record):
    opt_in(core)
    started = time.monotonic()
    record("enrollment_begin")
    control(core, "create", workspaceId=workspace, deviceName="Source")
    control(core, "acknowledge_words")
    if not wait_until(core._timeout, .25, lambda: status(core) == "up_to_date"):
        raise RuntimeError("source did not reach up_to_date after enrollment")
    record("enrollment_end", status=status(core), seconds=time.monotonic() - started)


def seed(core, size, enabled, record, check_size, on_enrolled):
    core.sign_in(name="Scale Owner")
    workspace = core.rpc("mutation", "workspaces:create", {"name": "Scale Workspace"})
    projects = core.batch("mutation", "projects:create",
                          [{"workspaceId": workspace, "name": f"Project {i}"} for i in range(4)])
    databases = [core.rpc("mutation", "databases:create", {
        "workspaceId": workspace, "projectId": project, "name": "Scale rows",
        "properties": [{"id": "title", "name": "Name", "type": "title"}],
    }) for project in projects[:3]]
    if enabled:
        enroll_source(core, workspace, record)
        on_enrolled()
    started = time.monotonic()
    issues, pages = [], []
    for part in series({"projectId": projects[i % len(projects)], "title": f"Scale issue {i}",
                        "status": "todo", "priority": 2} for i in range(size.issues)):
        issues.extend(issue["id"] for issue in core.batch("mutation", "issues:create", part))
        check_size()
    record("seed_issues", count=len(issues), seconds=time.monotonic() - started)
    for part in series({"issueId": issues[i % len(issues)], "body": f"Scale comment {i}"}
                       for i in range(size.comments)):
        core.batch("mutation", "issues:comment", part)
        check_size()
    for part in series({"workspaceId": workspace, "projectId": projects[i % len(projects)], "title": f"Scale page {i}"}
                       for i in range(size.pages)):
        pages.extend(core.batch("mutation", "docs:create", part))
        check_size()
    for revision in (1, 2):
        for part in series(enumerate(pages)):
            exports = None

            def initialized():
                nonlocal exports
                try:
                    exports = core.batch("action", "knowledge:exportPage", [{"docId": page} for _, page in part])
                    return True
                except SeedRpcError as error:
                    if error.code != "conflict" or "Document is being initialized" not in str(error):
                        raise
                    return False

            if not wait_until(core._timeout, 0.25, initialized):
                raise RuntimeError(f"document editor seed did not become visible at page {part[0][0]}")
            core.batch("action", "docs:write", [
                {"docId": page, "markdown": f"# Page {i}\n\nScale edit {revision}.\n",
                 "expectedRevision": snapshot["revision"], "baseVersion": snapshot["baseVersion"]}
                for (i, page), snapshot in zip(part, exports)
            ])
            check_size()
    record("seed_docs", count=len(pages), seconds=time.monotonic() - started)
    for database in databases:
        for part in series(({"title": f"Scale row {i}"} for i in range(size.rows)), 32):
            core.rpc("mutation", "databases:rowsAdd", {"databaseId": database, "rows": part})
            check_size()
    for i in range(size.files):
        quotient, remainder = divmod(size.file_bytes, size.files)
        core.upload(pages[i % len(pages)], i, quotient + (i < remainder))
        check_size()
        if (i + 1) % 25 == 0:
            record("seed_files_progress", count=i + 1, seconds=time.monotonic() - started)
    record("seed_complete", seconds=time.monotonic() - started)
    return workspace, issues, pages


def file_size(path):
    return path.stat().st_size if path.exists() else 0


def disk(core):
    return {label: file_size(path) for label, path in {
        "app": core.db, "app_wal": core.db.with_suffix(".db-wal"),
        "sync": core.sync_db, "sync_wal": core.sync_db.with_suffix(".db-wal"),
    }.items()}


def rss(pid):
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)])) * 1024


def usage(pid):
    stamp = {"rss": rss(pid)}
    if sys.platform.startswith("linux"):
        root = Path(f"/proc/{pid}")
        stat = (root / "stat").read_text().rsplit(") ", 1)[1].split()
        stamp["cpu_seconds"] = (int(stat[11]) + int(stat[12])) / os.sysconf("SC_CLK_TCK")
        switches = 0
        for thread in (root / "task").iterdir():
            try:
                lines = (thread / "status").read_text().splitlines()
            except FileNotFoundError:
                continue
            switches += sum(int(line.split()[1]) for line in lines
                            if line.startswith(("voluntary_ctxt_switches:", "nonvoluntary_ctxt_switches:")))
        stamp["live_thread_context_switches"] = switches
        stamp["disk_write_bytes"] = next(int(line.split()[1]) for line in (root / "io").read_text().splitlines()
                                         if line.startswith("write_bytes:"))
    elif sys.platform == "darwin":
        import ctypes

        # Darwin rusage_info_v4 through ri_diskio_byteswritten, followed by room
        # for the remaining fields. Counters are cumulative per process.
        names = ("user", "system", "package_wakes", "interrupt_wakes", "pageins", "wired", "resident", "footprint",
                 "start", "exit", "child_user", "child_system", "child_wakes", "child_interrupts", "child_pageins",
                 "child_elapsed", "disk_read_bytes", "disk_write_bytes")
        class Usage(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_ubyte * 16)] + [(name, ctypes.c_uint64) for name in names] + [
                ("rest", ctypes.c_uint64 * 32)]
        info = Usage()
        proc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        if proc.proc_pid_rusage(pid, 4, ctypes.byref(info)) != 0:
            raise OSError(ctypes.get_errno(), "proc_pid_rusage")
        class Timebase(ctypes.Structure):
            _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]

        timing = Timebase()
        if ctypes.CDLL(None).mach_timebase_info(ctypes.byref(timing)):
            raise RuntimeError("mach_timebase_info failed")
        seconds = (info.user + info.system) * timing.numer / timing.denom / 1e9
        stamp.update(cpu_seconds=seconds, package_wakes=info.package_wakes,
                     interrupt_wakes=info.interrupt_wakes, disk_write_bytes=info.disk_write_bytes)
    return stamp


def idle_sample(core):
    pid = core._process.pid
    counters = usage(pid)
    if core.fsync_probe:
        with core.log.open("rb") as log:
            counters["observed_fsyncs"] = sum(line.startswith(b"M_SCALE_FSYNC ") for line in log)
    if sys.platform.startswith("linux") and core.fsync_probe:
        sent, received = struct.unpack("=QQ", core.network_counters.read_bytes())
        counters.update(network_send_bytes=sent, network_receive_bytes=received)
    return counters


def start_nettop(cores, seconds, path):
    if sys.platform != "darwin" or seconds < 1:
        return None
    # Process totals can fall when a socket closes. Observe deltas each second.
    command = ["nettop", "-L", str(int(seconds) + 1), "-s", "1", "-n", "-P", "-x", "-d",
               "-J", "bytes_in,bytes_out"]
    for core in cores:
        command.extend(["-p", str(core._process.pid)])
    try:
        with path.open("wb") as output:
            return subprocess.Popen(command, stdout=output, stderr=subprocess.DEVNULL)
    except OSError:
        return None


def nettop_deltas(cores, path):
    names = {str(core._process.pid): core.name for core in cores}
    totals = {name: {"samples": 0, "network_send_bytes": 0, "network_receive_bytes": 0} for name in names.values()}
    frame = 0
    with path.open() as source:
        for row in csv.reader(source):
            if row and row[0] == "":
                frame += 1
                continue
            if frame < 2 or len(row) < 3:
                continue
            name = names.get(row[0].rsplit(".", 1)[-1])
            if name is None:
                continue
            try:
                received, sent = map(int, row[1:3])
            except ValueError:
                continue
            if received < 0 or sent < 0:
                continue
            totals[name]["samples"] += 1
            totals[name]["network_send_bytes"] += sent
            totals[name]["network_receive_bytes"] += received
    return totals


def wait_until(timeout, interval, action):
    deadline = time.monotonic() + timeout
    while True:
        if action():
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(interval, remaining))


def app_counts(probe, core, *, maintenance=True):
    counts, = probe.query(core.db, "scale-app", core._key, core._timeout)
    keys = ("issues", "comments", "docs", "revisions", "rows", "week_edits", "stored_files", "stored_bytes",
            "upload_staging_bytes", "prunable_pages")
    result = dict(zip(keys, map(int, counts)))
    if not maintenance:
        return result
    ((outbox, outbox_bytes, receipts),) = probe.query(core.db, "scale-outbox", core._key, core._timeout)
    ((plan_bytes,),) = probe.query(core.db, "scale-plan", core._key, core._timeout)
    ((stage,),) = probe.query(core.db, "scale-blobs", core._key, core._timeout)
    result.update(outbox=int(outbox), outbox_bytes=int(outbox_bytes) + int(plan_bytes), receipts=int(receipts),
                  blob_staging_bytes=int(stage))
    return result


def sync_counts(probe, core):
    data, = probe.query(core.sync_db, "scale-sync", sync_key(core.device_root), core._timeout)
    return dict(zip(("controls", "cursor", "staged_bytes", "prunable_pages"), map(int, data)))


def run(args, record):
    size = SMOKE if args.size == "smoke" else SIZES[args.size]
    a, b = (ScaleCore(name, args) for name in ("source", "peer"))
    probe = ProfileState(args.probe, {})
    record("fixture", requested=vars(size), sync=not args.off, core=args.core.name,
           history_override=args.history_entries, history_helper=bool(args.history_helper),
           enroll_after_seed=args.enroll_after_seed)
    def check_size():
        if args.cap_bytes:
            # Leave room for the next RPC batch or file and its WAL before rechecking.
            reserve = min(64 * 1024 * 1024, args.cap_bytes // 20)
            for core in (a, b):
                size = sum(path.stat().st_size for path in core.directory.rglob("*") if path.is_file())
                if size + reserve > args.cap_bytes:
                    raise RuntimeError(
                        f"{core.name} reached {size} bytes, leaving less than {reserve} bytes "
                        f"for the next write under the {args.cap_bytes}-byte cap"
                    )

    def prepair():
        if not args.pair_before_seed:
            return
        b.start()
        opt_in(b)
        lifecycle["pair"](a, b)
        if not wait_until(args.timeout, 1, lambda: status(b) == "up_to_date"):
            raise RuntimeError("peer did not activate before bulk seeding")
        record("paired_before_seed")
        b.stop()

    with contextlib.ExitStack() as cleanup:
        cleanup.callback(b.stop)
        cleanup.callback(a.stop)
        a.start()
        workspace, issues, pages = seed(a, size, not args.off and not args.enroll_after_seed, record, check_size, prepair)
        if args.enroll_after_seed:
            record("standalone_clean_start", seconds=a.restart(), source_usage=usage(a._process.pid))
            record("standalone_kill_restart", seconds=a.restart(killed=True), source_usage=usage(a._process.pid))
            record("standalone_size", disk=disk(a), app=app_counts(probe, a))
            enroll_source(a, workspace, record)
            check_size()
        if not args.off and args.history_helper:
            a.stop()
            subprocess.run([args.history_helper, a.db, a.sync_db.parent, str(args.history_entries or size.controls)],
                           input=f"{a._key}\n{a.device_root}\n", text=True, check=True)
            check_size()
            record("clean_start", seconds=a.start(), source_usage=usage(a._process.pid))
        else:
            record("clean_start", seconds=a.restart(), source_usage=usage(a._process.pid))
        record("kill_restart", seconds=a.restart(killed=True), source_usage=usage(a._process.pid))
        source_app = app_counts(probe, a)
        record("source_size", disk=disk(a), app=source_app,
               sync=None if args.off else sync_counts(probe, a))
        if args.off or args.start_only:
            return
        seen = None
        seen_counts = None
        if args.pair_before_seed:
            started = time.monotonic()
            record("first_copy_begin", peer_already_enrolled=True)
            b.start()
        else:
            b.start()
            opt_in(b)
            started = time.monotonic()
            record("first_copy_begin", peer_already_enrolled=False)
            try:
                lifecycle["pair"](a, b)
            except Exception:
                record("pair_refused", seconds=time.monotonic() - started,
                       source=sync_counts(probe, a), peer=sync_counts(probe, b))
                raise
            record("pair_accepted", seconds=time.monotonic() - started)
        rows_at = None
        files_at = None
        waiting_for_contents = False
        sample_pages = [pages[index] for index in sorted({0, len(pages) // 2, len(pages) - 1})]
        app = source_app

        def fresh_copy():
            nonlocal seen, seen_counts, rows_at, files_at, waiting_for_contents
            check_size()
            state = status(b)
            if state != seen:
                seen = state
                record("first_copy_status", status=state, seconds=time.monotonic() - started)
            counts = app_counts(probe, b, maintenance=False)
            data_counts = {key: counts[key] for key in ("issues", "comments", "docs", "revisions", "rows",
                                                       "stored_files", "stored_bytes")}
            if data_counts != seen_counts:
                seen_counts = data_counts
                record("first_copy_progress", seconds=time.monotonic() - started, counts=data_counts)
            if rows_at is None and all(counts[key] >= app[key] for key in ("issues", "comments", "docs", "rows")):
                rows_at = time.monotonic() - started
                record("first_copy_rows", seconds=rows_at, counts=counts)
            if (files_at is None and counts["stored_files"] >= app["stored_files"]
                    and counts["stored_bytes"] >= app["stored_bytes"]):
                files_at = time.monotonic() - started
                record("first_copy_files", seconds=files_at, files=counts["stored_files"], bytes=counts["stored_bytes"])
            if rows_at is None or files_at is None or state != "up_to_date":
                return False
            try:
                contents = b.batch("action", "knowledge:exportPage", [{"docId": page} for page in sample_pages])
            except SeedRpcError as error:
                if error.code != "conflict" or "Document is being initialized" not in str(error):
                    raise
                contents = []
            ready = len(contents) == len(sample_pages) and all("Scale edit 2." in page["markdown"] for page in contents)
            if not ready and not waiting_for_contents:
                waiting_for_contents = True
                record("waiting_for_page_contents", seconds=time.monotonic() - started)
            return ready

        if not wait_until(args.copy_timeout, 2, fresh_copy):
            record("first_copy_timeout", seconds=time.monotonic() - started, counts=app_counts(probe, b),
                   expected=app, status=seen, disk=disk(b), sync=sync_counts(probe, b))
            return
        received = app_counts(probe, b)
        record("first_copy_rows_and_files", seconds=time.monotonic() - started, counts=received,
               revision_history_complete=received["revisions"] >= app["revisions"],
               expected_revisions=app["revisions"], sampled_page_contents=len(sample_pages))
        if not wait_until(args.copy_timeout, 1, lambda: status(a) == status(b) == "up_to_date"):
            record("settlement_timeout", source=status(a), peer=status(b))
            return
        b.stop()
        edit_ids = issues[:size.week_edits]
        for part in series({"issueId": issue, "title": f"Week edit {i}"} for i, issue in enumerate(edit_ids)):
            a.batch("mutation", "issues:update", part)
        app = app_counts(probe, a)
        started = time.monotonic()
        b.start()

        def week_done():
            counts = app_counts(probe, b, maintenance=False)
            return counts["week_edits"] >= len(edit_ids) and status(b) == "up_to_date"

        caught_up = wait_until(args.copy_timeout, 2, week_done)
        record("catch_up", seconds=time.monotonic() - started, completed=caught_up,
               expected_edits=len(edit_ids), app=app_counts(probe, b), source_app=app)

        if not caught_up or not wait_until(args.copy_timeout, 1, lambda: status(a) == status(b) == "up_to_date"):
            record("idle_skipped", source=status(a), peer=status(b))
            return
        for core in (a, b):
            record("settled_size", core=core.name, disk=disk(core), app=app_counts(probe, core), sync=sync_counts(probe, core))
        cores = (a, b)
        baseline = {core.name: idle_sample(core) for core in cores}
        idle = time.monotonic()
        nettop_path = args.logs / "idle-network.csv"
        observer = start_nettop(cores, args.idle_seconds, nettop_path)
        try:
            time.sleep(args.idle_seconds)
            idle_end = {core.name: idle_sample(core) for core in cores}
            elapsed = time.monotonic() - idle
        finally:
            if observer is not None:
                try:
                    observer.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    observer.kill()
                    observer.wait()
        network = nettop_deltas(cores, nettop_path) if observer is not None else None
        record("idle", seconds=elapsed, start=baseline, end=idle_end, nettop_deltas=network)
        time.sleep(max(0, args.hour_seconds - (time.monotonic() - idle)))
        record("hour", usage={core.name: usage(core._process.pid) for core in (a, b)})

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--size", required=True, choices=(*SIZES, "smoke"))
    for name in ("core", "profiles", "logs", "probe", "history-helper", "fsync-probe"):
        parser.add_argument("--" + name, type=lambda value: Path(value).resolve(), required=name in ("core", "profiles", "logs", "probe"))
    parser.add_argument("--timeout", type=float, default=900)
    parser.add_argument("--copy-timeout", type=float, default=1800)
    parser.add_argument("--idle-seconds", type=float, default=1800)
    parser.add_argument("--hour-seconds", type=float, default=3600)
    parser.add_argument("--cap-bytes", type=int, default=3_000_000_000 if sys.platform == "darwin" else 0)
    parser.add_argument("--history-entries", type=int, help="override the signed-log target for an independent startup test")
    parser.add_argument("--off", action="store_true")
    parser.add_argument("--start-only", action="store_true")
    parser.add_argument("--enroll-after-seed", action="store_true",
                        help="measure an existing standalone workspace's first native baseline and subsequent startup")
    parser.add_argument("--pair-before-seed", action="store_true",
                        help="time bulk sync to an enrolled peer instead of measuring fresh enrollment")
    args = parser.parse_args()
    if args.enroll_after_seed and (args.off or args.pair_before_seed):
        parser.error("--enroll-after-seed requires an enabled fixture and cannot pre-pair")
    if args.pair_before_seed and (args.off or args.start_only):
        parser.error("--pair-before-seed requires an enabled two-core run")
    if args.history_entries is not None and (not args.history_helper or args.off):
        parser.error("--history-entries requires an enabled fixture and --history-helper")
    if args.size == "upper" and sys.platform == "darwin":
        parser.error("run the upper fixture on the workstation NVMe")
    if args.logs.is_relative_to(args.profiles):
        parser.error("logs must survive fixture cleanup")
    args.logs.mkdir(parents=True)
    args.profiles.mkdir(parents=True, mode=0o700)

    def record(phase, **data):
        print(json.dumps({"phase": phase, **data}, sort_keys=True), flush=True)

    def interrupt(signum, _frame):
        raise InterruptedError(f"received signal {signum}")

    signal.signal(signal.SIGTERM, interrupt)
    with (args.logs / "results.jsonl").open("w") as output, contextlib.redirect_stdout(output):
        try:
            run(args, record)
        except Exception as error:
            record("error", type=type(error).__name__, detail=str(error))
            raise


if __name__ == "__main__":
    main()
