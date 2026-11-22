"""Host-side soak peer. The inherited G5 HTTP and process paths stay host-local."""

from collections import Counter
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace

sys.dont_write_bytecode = True
from g5 import network_path_logs
from profile_state import ProfileState, sync_key
from release import ANSI, committed_paths
from soak_state import digest, read, save

SPEC = importlib.util.spec_from_file_location("g5_peer", Path(__file__).with_name("g5-peer.py"))
G5 = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(G5)

ROG_LOGS = Path("/mnt/rog-data/Media/krnl-build/m-soak")
ROG_PROFILES = Path.home() / ".cache" / "m-soak"
LEASE_SECONDS = 180
LEVEL = re.compile(r"\b(WARN|ERROR)\s+([^: ]+(?:::[^: ]+)*):\s*(.*)")
VOLATILE = re.compile(r'"[^"]*"|\b[\da-f]{12,}\b|\b\d+(?:\.\d+)?(?:ms|s)?\b', re.I)


class ExitPeer(BaseException):
    pass


class Capture:
    def __init__(self, logs):
        self.logs = logs
        self.path = logs / "trace-tail.log"
        self.snapshot = logs / "counters.json"
        previous = read(self.snapshot) if self.snapshot.exists() else {}
        self.messages = Counter(previous.get("messages", {}))
        self.pulls = Counter(previous.get("pulls", {}))
        self.completed = Counter(previous.get("completed", {}))
        self.selected = previous.get("selected", {})
        self.lock = threading.Lock()
        self.thread = None

    def start(self, stream):
        self.thread = threading.Thread(target=self.collect, args=(stream,), daemon=True)
        self.thread.start()

    def collect(self, stream):
        # At most one bounded on-disk tail plus a fixed-size unique-key map.
        with stream:
            for raw in stream:
                line = ANSI.sub("", raw.decode(errors="replace")).rstrip()[:2048]
                with self.lock:
                    level = LEVEL.search(line)
                    if level:
                        msg = f"{level[1]} {level[2]}: {VOLATILE.sub('#', level[3])[:300]}"
                        if msg not in self.messages and len(self.messages) >= 500:
                            msg = f"{level[1]} unique-message limit exceeded"
                        self.messages[msg] += 1
                    if "v2 sync pull" in line or "iroh::_events::path::selected" in line:
                        with self.path.open("a", encoding="utf-8") as log:
                            log.write(line + "\n")
                        if self.path.stat().st_size > 128 * 1024:
                            self.fold()

    def fold(self):
        if self.path.exists():
            self.pulls.update(committed_paths([self.path]))
            self.completed.update(committed_paths([self.path], completed_only=True))
            # Addresses are diagnostic only. Authenticated committed framing counts establish the path.
            choices = network_path_logs([self.path], (), ())
            self.selected = {name: sorted(set(choices[name]) | set(self.selected.get(name, [])))[-32:]
                             for name in choices}
            self.path.unlink()
        counters = {"messages": dict(self.messages), "pulls": dict(self.pulls),
                    "completed": dict(self.completed), "selected": self.selected}
        save(self.snapshot, counters)
        return counters

    def drain(self):
        with self.lock:
            return self.fold()

    def stopped(self):
        if self.thread:
            self.thread.join(timeout=3)
        return self.drain()


def size(path):
    return path.stat().st_size if path.exists() else 0


def process_metrics(pid):
    proc = Path(f"/proc/{pid}")
    if sys.platform.startswith("linux"):
        fields = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
        return (int(fields["VmRSS"].split()[0]) * 1024, len(list((proc / "fd").iterdir())),
                int(fields["Threads"]))
    rss = subprocess.check_output(["ps", "-p", str(pid), "-o", "rss="], text=True, timeout=10)
    threads = subprocess.check_output(["ps", "-M", "-p", str(pid), "-o", "pid="], text=True, timeout=10)
    fds = subprocess.run(["/usr/sbin/lsof", "-a", "-p", str(pid), "-Ff"], capture_output=True, text=True, timeout=10)
    open_fds = sum(line[1:].isdigit() for line in fds.stdout.splitlines() if line.startswith("f"))
    if not open_fds:
        raise G5.FixtureError("could not count the fixture core's file descriptors")
    return int(rss) * 1024, open_fds, len(threads.splitlines())


def birth(pid):
    """Identify this launch without reading its command line or credentials."""
    if sys.platform.startswith("linux"):
        try:
            stat = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        except (FileNotFoundError, ProcessLookupError):
            return None
        return stat[19] if stat[0] != "Z" else None
    result = subprocess.run(["ps", "-p", str(pid), "-o", "state=", "-o", "lstart="],
                            capture_output=True, text=True, timeout=5)
    state = result.stdout.strip().split(maxsplit=1)
    return state[1] if len(state) == 2 and not state[0].startswith("Z") else None


def reap_owned(logs):
    path = logs / "owned-core.json"
    if not path.exists():
        return
    owner = read(path)
    pid, stamp = owner["pid"], owner["start"]
    for sig, timeout in ((signal.SIGTERM, 12), (signal.SIGKILL, 5)):
        if birth(pid) != stamp:
            break
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            break
        deadline = time.monotonic() + timeout
        while birth(pid) == stamp and time.monotonic() < deadline:
            time.sleep(0.1)
    if birth(pid) == stamp:
        raise G5.FixtureError(f"owned core {pid} did not exit")
    path.unlink()


class Peer(G5.Peer):
    def __init__(self, scratch, core, probe, queue_probe, side, logs, loopback):
        self.logs = logs
        self.loopback = loopback
        self.probe = probe
        self.queue_probe = queue_probe
        self.capture = Capture(logs)
        meta = scratch / "private.json"
        if meta.exists():
            self.profile = scratch / "profile"
            self.core, self.side = core, side
            self.db = self.profile / "krnl.db"
            prior = read(meta)
            self.keys, self.token = prior["keys"], prior["token"]
            self.process, self.port, self.cancelled = None, None, False
        else:
            super().__init__(scratch, core, side, False)
            save(meta, {"keys": self.keys, "token": self.token})
        self.scratch = logs
        self.relay = False
        self.generation = 0
        if (record := logs / "generation.json").exists():
            self.generation = read(record)["generation"]

    def popen(self, args, **options):
        if self.loopback:
            args.append("--sync-loopback")
        options["stderr"] = subprocess.PIPE
        process = self.process = subprocess.Popen(args, **options)
        if stamp := birth(process.pid):
            save(self.logs / "owned-core.json", {"pid": process.pid, "start": stamp})
        self.capture.start(process.stderr)
        return process

    def start(self, timeout, relay=False):
        self.relay = relay
        save(self.logs / "generation.json", {"generation": self.generation + 1})
        # G5 supplies the fresh localhost HTTP setup and the production relay flag.
        G5.subprocess = SimpleNamespace(Popen=self.popen, DEVNULL=subprocess.DEVNULL,
                                        TimeoutExpired=subprocess.TimeoutExpired)
        try:
            result = super().start(timeout)
        finally:
            G5.subprocess = subprocess
            (self.logs / f"serve-{self.generation}.stderr.log").unlink(missing_ok=True)
        status, health = self.dispatch("http", {"method": "GET", "path": "/api/health"})
        if status != 200 or health.get("people", False) is not False:
            raise G5.FixtureError("production core health did not disable fixture identities")
        return result

    def stop(self):
        output = super().stop()
        reap_owned(self.logs)
        self.capture.stopped()
        return output

    def metrics(self):
        result = {"generation": self.generation, "db_bytes": size(self.db),
                  "app_wal_bytes": size(self.db.with_name(self.db.name + "-wal"))}
        sync = self.db.with_suffix(".db.sync") / "sync.db"
        result["sync_db_bytes"] = size(sync)
        result["sync_wal_bytes"] = size(sync.with_name("sync.db-wal"))
        result["wal_bytes"] = result["app_wal_bytes"] + result["sync_wal_bytes"]
        result["blob_bytes"] = sum(size(path) for root in (self.profile / "blobs", sync.parent / "blobs")
                                   for path in root.rglob("*") if path.is_file())
        process = self.process
        result["running"] = bool(process and process.poll() is None)
        if result["running"]:
            result["rss_bytes"], result["fds"], result["threads"] = process_metrics(process.pid)
        elif process:
            result["exit_code"] = process.returncode
        else:
            result["expected_down"] = True
        if self.db.exists() and sync.exists():
            try:
                state = ProfileState(str(self.probe), {self.side: self.keys[1]}).sample(
                    SimpleNamespace(db=self.db, _key=self.keys[0], name=self.side), 8)
            except (RuntimeError, subprocess.TimeoutExpired):
                result["probe_busy"] = True
            else:
                result.update(state)
                result["outbox_depth"] = max(0, state["outbox"] - state["sealed_through"])
                try:
                    sample = subprocess.check_output([self.queue_probe, sync], input=sync_key(self.keys[1]),
                                                     text=True, stderr=subprocess.DEVNULL, timeout=8)
                    staged, pending, bytes_ = map(int, sample.split())
                except (OSError, ValueError, subprocess.SubprocessError):
                    result["probe_busy"] = True
                else:
                    result["inbox_depth"] = staged + pending
                    result["inbox_bytes"] = state["staged_bytes"] + bytes_
                    result["pending_batches"] = pending
        return result

    def dispatch(self, command, args):
        if command == "metrics":
            return self.metrics()
        if command == "logs":
            return self.capture.drain()
        if command == "stop_flag":
            return (self.logs / "STOP").exists()
        if command == "alive":
            return {"running": bool(self.process and self.process.poll() is None),
                    "expected_down": self.process is None}
        return super().dispatch(command, args)


def cancelled(*_):
    raise ExitPeer()


def main():
    command, profile, logs, binary, probe, queue, side, loopback = sys.argv[1:]
    os.umask(0o077)
    profile, logs, binary, probe = map(lambda p: Path(p).expanduser().resolve(), (profile, logs, binary, probe))
    queue = Path(queue).expanduser().resolve()
    if side == "rog" and (ROG_LOGS not in logs.parents or ROG_PROFILES not in profile.parents
                         or any(ROG_LOGS not in p.parents for p in (binary, probe, queue))):
        raise SystemExit("workstation fixture roots were outside the soak lane")
    if command == "inspect":
        print(json.dumps({"core_sha256": digest(binary), "probe_sha256": digest(probe),
                          "queue_probe_sha256": digest(queue),
                          "profile_free_bytes": shutil.disk_usage(profile.parent).free,
                          "log_free_bytes": shutil.disk_usage(logs.parent).free}))
        return
    if command == "stop":
        if logs.exists():
            (logs / "STOP").touch()
            with (logs / "peer.lock").open("a") as lock:
                # Acquiring the ownership lock confirms the peer stopped its child and exited.
                signal.signal(signal.SIGALRM, cancelled)
                signal.alarm(45)
                fcntl.flock(lock, fcntl.LOCK_EX)
                reap_owned(logs)
            print("stopped", flush=True)
        return
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    logs.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (logs / "peer.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if (logs / "STOP").exists():
            return
        reap_owned(logs)
        fixture = Peer(profile, binary, probe, queue, side, logs, loopback == "1")
        signal.signal(signal.SIGTERM, cancelled)
        signal.signal(signal.SIGINT, cancelled)
        signal.signal(signal.SIGHUP, cancelled)
        try:
            print('{"value":"ready"}', flush=True)
            for_peer(fixture)
        except (ExitPeer, BrokenPipeError):
            pass
        finally:
            fixture.stop()


def for_peer(fixture):
    idle = 0
    while not (fixture.logs / "STOP").exists() and idle < LEASE_SECONDS:
        if not select.select([sys.stdin], [], [], 1)[0]:
            idle += 1
            continue
        line = sys.stdin.readline()
        if not line:
            break
        idle = 0
        request = json.loads(line)
        if request["command"] == "end":
            break
        try:
            result = fixture.dispatch(request["command"], request.get("args", {}))
            answer = {"value": result}
        except G5.FixtureError as error:
            answer = {"error": str(error)}
        except Exception as error:
            answer = {"error": type(error).__name__}
        if fixture.cancelled:
            break
        print(json.dumps(answer), flush=True)


if __name__ == "__main__":
    main()
