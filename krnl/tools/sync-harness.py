#!/usr/bin/env python3
"""Run the H1 smoke test with `python3 krnl/tools/sync-harness.py --core PATH`.

To use from a scenario, load this file with runpy.run_path and take `Harness`
from its returned namespace. Inside `with Harness(binary) as run:`, `run.a`
and `run.b` are separate profiles. `core.sign_in()` ensures the profile's local
user, and `core.rpc("query", "users:me")` returns its value. Pass `person=`
to either method to use the side-by-side test identity header. Use `core.rpc`
directly when checking onboarding, before deciding whether to ensure a user.

The current core exposes its scheduler's due/running count. Sync barriers and
clock changes require adapters backed by actual core controls.
"""

from __future__ import annotations

from abc import abstractmethod
import argparse
from contextlib import contextmanager, redirect_stderr
import http.client
from io import StringIO
import json
import math
import os
from pathlib import Path
from queue import Empty, Queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Protocol


class HarnessError(RuntimeError):
    pass


class NotWired(HarnessError):
    """The running core has no adapter for this test control."""


class RpcError(HarnessError):
    def __init__(self, core, path, result):
        self.result = result
        self.data = result.get("errorData")
        super().__init__(f"{core}: {path}: {result.get('errorMessage', 'RPC failed')}")


class Transport(Protocol):
    """Implement against the real loopback sync service using the supplied deadline budget."""

    @abstractmethod
    def set_partitioned(self, a: Core, b: Core, blocked: bool, *, timeout: float) -> None:
        """Acknowledge a bidirectional link change after it takes effect on live rounds too.

        Keep the fault keyed to the profiles across process restarts. The core
        must come up with the same fault in force before starting transport.
        """

    @abstractmethod
    def flush(self, cores: tuple[Core, ...], *, timeout: float) -> None:
        """Checkpoint all local writes committed before this call for the selected cores."""

    @abstractmethod
    def status(self, core: Core, *, timeout: float) -> dict:
        """Return a dict with boolean `idle` and pending-work diagnostics.

        `idle` requires no outstanding transfer (including in-flight peer
        traffic), apply, repair or projection work through the flushed
        checkpoint. Include heads and outbox state as needed by the scenario.
        """


def _seconds(value):
    if not math.isfinite(value) or value <= 0:
        raise ValueError("timeout must be finite and positive")
    return value


def _drain_stdout(stream, startup):
    # The first line carries the launch token. Keep it out of the diagnostic log.
    with stream:
        startup.put(stream.readline(8192))
        while stream.read(8192):
            pass


class Core:
    def __init__(self, name, directory, binary, timeout):
        self.name = name
        self.directory = directory
        self.profile = directory / "profile"
        self.data_dir = directory / "data"
        self.db = self.data_dir / "krnl.db"
        self._binary = binary
        self._timeout = timeout
        self._key = secrets.token_hex(32)
        self._token = None
        self._process = None
        self._reader = None
        self.port = None
        self.generation = 0

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}" if self.port is not None else None

    @property
    def log(self):
        return self.directory / f"serve-{self.generation}.stderr.log"

    def _spawn(self, extra_args, sync_profile):
        self.generation += 1
        self.data_dir.mkdir(parents=True, exist_ok=True)
        scratch = self.directory / "tmp"
        for path in (self.profile, scratch):
            path.mkdir(exist_ok=True)
        # A fresh home and allowlisted environment keep hosted credentials,
        # proxy configuration and real profile state out of the child.
        child_env = {
            "PATH": os.defpath,
            "HOME": str(self.profile),
            "XDG_CONFIG_HOME": str(self.profile / "config"),
            "XDG_DATA_HOME": str(self.profile / "share"),
            "XDG_CACHE_HOME": str(self.profile / "cache"),
            "XDG_STATE_HOME": str(self.profile / "state"),
            "USERPROFILE": str(self.profile),
            "APPDATA": str(self.profile / "config"),
            "LOCALAPPDATA": str(self.profile / "share"),
            "TMPDIR": str(scratch),
            "TMP": str(scratch),
            "TEMP": str(scratch),
        }
        if os.name == "nt":
            child_env["SystemRoot"] = os.environ["SystemRoot"]
        if sync_profile:
            child_env["KRNL_TEST_SYNC_PROFILE"] = "1"
        argv = [
            self._binary, "--db", self.db, "--key-hex", self._key,
            "--port", "0", "--name", f"Sync Core {self.name}", *extra_args,
        ]
        startup = Queue(maxsize=1)
        with self.log.open("wb") as stderr:
            self._process = subprocess.Popen(
                argv, cwd=self.directory, env=child_env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=stderr, start_new_session=os.name == "posix",
            )
        reader = threading.Thread(target=_drain_stdout, args=(self._process.stdout, startup), daemon=True)
        reader.start()
        self._reader = reader
        return startup

    def _ready(self, startup):
        until = time.monotonic() + self._timeout
        try:
            line = startup.get(timeout=self._timeout)
        except Empty:
            raise TimeoutError(f"{self.name}: no startup announcement after {self._timeout:g}s") from None
        if not line:
            try:
                code = self._process.wait(timeout=max(0, until - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise HarnessError(f"{self.name}: krnl-serve closed stdout before announcing its port") from None
            raise HarnessError(f"{self.name}: krnl-serve exited ({code}) before announcing its port")
        try:
            launch = json.loads(line)
            match = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{1,5})", launch["url"])
            port = int(match[1]) if match else 0
            token = launch["token"]
            if not 0 < port <= 65535 or not isinstance(token, str) or not token:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise HarnessError(f"{self.name}: invalid loopback startup announcement") from None
        self.port, self._token = port, token
        health = self.request("GET", "/api/health", timeout=_remaining(until, f"{self.name} startup"))
        if not isinstance(health, dict) or health.get("ok") is not True or health.get("people") is not True:
            raise HarnessError(f"{self.name}: expected a healthy krnl-serve built with --features test-identities")

    def _stop(self):
        process = self._process
        if process is None:
            return
        if process.poll() is None:
            if os.name == "posix":
                process.send_signal(signal.SIGINT)  # krnl-serve's graceful shutdown
            else:
                process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if self._reader is not None:
            self._reader.join(timeout=1)
        else:
            process.stdout.close()
        self._process = self._reader = self._token = self.port = None

    def request(self, method, path, body=None, *, person=None, timeout=None):
        """Make an authenticated JSON request directly to this core's loopback port."""
        if self.port is None or self._process.poll() is not None:
            raise HarnessError(f"{self.name}: core is down (see {self.log})")
        headers = {"Authorization": f"Bearer {self._token}"}
        if person is not None:
            headers["X-Krnl-Person"] = person
        if body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body, allow_nan=False).encode()
        seconds = _seconds(self._timeout if timeout is None else timeout)
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=seconds)
        try:
            connection.request(method, path, body, headers)
            with connection.getresponse() as response:
                if not 200 <= response.status < 300:
                    request_id = response.getheader("X-Request-Id", "unknown")
                    raise HarnessError(f"{self.name}: {method} {path}: HTTP {response.status} (request {request_id})")
                body = response.read()
            return json.loads(body) if body else None
        except TimeoutError:
            raise TimeoutError(f"{self.name}: {method} {path} timed out") from None
        except (OSError, http.client.HTTPException, ValueError):
            raise HarnessError(f"{self.name}: {method} {path}: invalid or unavailable HTTP response") from None
        finally:
            connection.close()

    def rpc(self, kind, path, args=None, *, person=None, op_id=None, timeout=None):
        """Return one RPC value, or raise RpcError with the original RPC error envelope."""
        call = {"kind": kind, "path": path, "args": {} if args is None else args}
        if op_id is not None:
            call["opId"] = op_id
        reply = self.request("POST", "/api/rpc", {"calls": [call]}, person=person, timeout=timeout)
        try:
            (result,) = reply["results"]
            if result["status"] == "success":
                return result["value"]
            if result["status"] == "error":
                raise RpcError(self.name, path, result)
        except (KeyError, TypeError, ValueError):
            pass
        raise HarnessError(f"{self.name}: {path}: malformed RPC response")

    def sign_in(self, *, person=None, **hints):
        return self.rpc("mutation", "users:ensure", hints, person=person)


def _remaining(deadline, what):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError(f"timed out waiting for {what}")
    return seconds


class Harness:
    """Context owning the cores and temporary profiles for one scenario.

    `launch_args(core)` may supply test-only flags on each start. `clock`, if
    supplied, is a callable `(core, unix_ms, *, timeout)` that acknowledges a
    change to that core's clock (`None` restores real time). A scenario may
    reapply a clock after restart if its adapter uses in-memory overrides.
    `sync_profile=True` opts an isolated test-identities core into the test
    sync profile. The standard H1 smoke leaves that profile disabled.
    """

    def __init__(self, binary, *, timeout=30, keep=False, transport=None, clock=None, launch_args=None, sync_profile=False):
        self.binary = Path(binary).resolve(strict=True)
        self.timeout = _seconds(timeout)
        self.keep = keep
        self.transport = transport
        self.clock = clock
        self.launch_args = launch_args
        self.sync_profile = sync_profile
        self.root = None
        self.cores = {}
        self._active = False
        self._previous_handlers = {}
        self._defer_interrupt = False
        self._interrupted = None

    def _interrupt(self, signum, _frame):
        self._interrupted = signum
        if not self._defer_interrupt:
            self._check_interrupt()

    def _check_interrupt(self):
        if self._interrupted is not None:
            raise SystemExit(128 + self._interrupted)

    @contextmanager
    def _process_change(self):
        # Finish recording ownership of a new process before handling a signal.
        self._defer_interrupt = True
        try:
            yield
        finally:
            self._defer_interrupt = False

    def __enter__(self):
        if self.root is not None:
            raise HarnessError("a harness instance is used for one scenario")
        try:
            with self._process_change():
                if threading.current_thread() is threading.main_thread():
                    for sig in (signal.SIGINT, signal.SIGTERM):
                        self._previous_handlers[sig] = signal.signal(sig, self._interrupt)
                self.root = Path(tempfile.mkdtemp(prefix="krnl-sync-harness-"))
                self._active = True
            self._check_interrupt()
            self.a = self.add_core("a")
            self.b = self.add_core("b")
            return self
        except BaseException:
            self.__exit__(*sys.exc_info())
            raise

    def __exit__(self, exc_type, _exc, _traceback):
        cleanup_errors = []
        with self._process_change():
            try:
                for core in reversed(self.cores.values()):
                    if exc_type is None and core._process is not None and core._process.poll() is not None:
                        cleanup_errors.append(f"{core.name}: core exited ({core._process.returncode}) during the scenario")
                    try:
                        core._stop()
                    except OSError as error:
                        cleanup_errors.append(f"{core.name}: cleanup: {error}")
                if self.root is not None:
                    failed = exc_type is not None or cleanup_errors or self._interrupted is not None
                    if failed or self.keep:
                        print(f"sync harness: retained profiles and stderr logs in {self.root}", file=sys.stderr)
                    else:
                        shutil.rmtree(self.root)
                for error in cleanup_errors:
                    print(f"sync harness: {error}", file=sys.stderr)
            finally:
                self._active = False
                for sig, handler in self._previous_handlers.items():
                    signal.signal(sig, handler)
        if exc_type is None:
            self._check_interrupt()
            if cleanup_errors:
                raise HarnessError("core process failure during the scenario or cleanup")

    def _start(self, core):
        extra_args = self.launch_args(core) if self.launch_args else ()
        try:
            with self._process_change():
                startup = core._spawn(extra_args, self.sync_profile)
            self._check_interrupt()
            core._ready(startup)
        except BaseException:
            with self._process_change():
                core._stop()
            raise
        return core

    def add_core(self, name):
        """Start a new isolated profile, for example a third store-and-forward member."""
        if not self._active:
            raise HarnessError("start cores inside the harness context")
        if not re.fullmatch(r"[a-z][a-z0-9-]*", name) or name in self.cores:
            raise ValueError(f"invalid or duplicate core name: {name!r}")
        core = Core(name, self.root / name, self.binary, self.timeout)
        self.cores[name] = core
        return self._start(core)

    def stop(self, core):
        if not self._active or self.cores.get(core.name) is not core:
            raise HarnessError("stop cores owned by the active harness context")
        with self._process_change():
            core._stop()
        self._check_interrupt()

    def restart(self, core):
        """Restart with the same profile and DB key. `core.url` reflects the new port."""
        self.stop(core)
        return self._start(core)

    def _sync(self):
        if self.transport is None:
            raise NotWired("sync transport is not wired yet in krnl-serve. Supply a real transport adapter.")
        return self.transport

    def partition(self, a=None, b=None):
        self._sync().set_partitioned(a or self.a, b or self.b, True, timeout=self.timeout)

    def heal(self, a=None, b=None):
        self._sync().set_partitioned(a or self.a, b or self.b, False, timeout=self.timeout)

    def set_clock(self, core, unix_ms):
        if self.clock is None:
            raise NotWired("clock control is not wired yet in krnl-serve. Supply a real clock adapter.")
        self.clock(core, unix_ms, timeout=self.timeout)

    def flush(self, cores=None, *, timeout=None):
        selected = tuple(self.cores.values() if cores is None else cores)
        return self._sync().flush(selected, timeout=_seconds(self.timeout if timeout is None else timeout))

    @staticmethod
    def _jobs(core, *, timeout):
        result = core.request("GET", "/api/test/jobs", timeout=timeout)
        count = result.get("busy") if isinstance(result, dict) else None
        if type(count) is not int or count < 0:
            raise HarnessError(f"{core.name}: missing scheduler job count")
        return count

    def _wait(self, what, sample, settled, cores, timeout):
        selected = tuple(self.cores.values() if cores is None else cores)
        if not selected:
            raise ValueError("wait requires at least one core")
        seconds = _seconds(self.timeout if timeout is None else timeout)
        deadline = time.monotonic() + seconds
        last = {}
        try:
            while True:
                for core in selected:
                    last[core.name] = sample(core, timeout=_remaining(deadline, what))
                _remaining(deadline, what)
                if all(settled(value) for value in last.values()):
                    return last
                time.sleep(min(0.1, _remaining(deadline, what)))
        except TimeoutError as error:
            raise TimeoutError(f"{what} did not settle within {seconds:g}s (last observations {last!r}, {error})") from None

    def wait_for_jobs(self, cores=None, *, timeout=None):
        """Wait for local due and running jobs to drain on all selected cores."""
        return self._wait("scheduler jobs", self._jobs, lambda count: count == 0, cores, timeout)

    def wait_for_quiescence(self, cores=None, *, timeout=None):
        """After flush, wait for actual sync, projections and due jobs to become idle."""
        transport = self._sync()

        def sample(core, *, timeout):
            until = time.monotonic() + timeout
            jobs = self._jobs(core, timeout=timeout)
            status = transport.status(core, timeout=_remaining(until, "sync status"))
            if not isinstance(status, dict) or type(status.get("idle")) is not bool:
                raise HarnessError(f"{core.name}: sync status must report a boolean idle field")
            return {"sync": status, "jobs": jobs}

        return self._wait("sync", sample, lambda s: s["sync"]["idle"] and s["jobs"] == 0, cores, timeout)


def _check(condition, message):
    if not condition:
        raise AssertionError(message)


def smoke(binary, timeout):
    with Harness(binary, timeout=timeout) as run:
        a, b = run.a, run.b
        _check(a.port != b.port and a.db != b.db and a.profile != b.profile, "profiles share an endpoint or a path")
        ids = [core.sign_in() for core in (a, b)]
        _check(all(isinstance(user, str) and user for user in ids) and ids[0] != ids[1], "expected two distinct users")
        for core, user in zip((a, b), ids):
            _check(core.rpc("query", "users:me")["_id"] == user, f"{core.name}: signed-in user differs")
        print("PASS: two isolated loopback cores signed in and answered users:me")

        old_a, old_b = a._process, b._process
        run.restart(a)
        _check(old_a.returncode is not None and a._process is not old_a, "A did not shut down and restart")
        _check(a.rpc("query", "users:me")["_id"] == ids[0], "A lost its user after restart")
        _check(b._process is old_b and b.rpc("query", "users:me")["_id"] == ids[1], "B changed during A's restart")
        print("PASS: A restarted with its original user and B stayed up")

        _check(run.wait_for_jobs() == {"a": 0, "b": 0}, "unexpected scheduler job counts")
        for control in (run.partition, run.heal, lambda: run.set_clock(a, 0), run.flush, run.wait_for_quiescence):
            try:
                control()
            except NotWired as error:
                _check("not wired yet" in str(error), "missing capability diagnostic")
            else:
                raise AssertionError("an unwired control appeared to succeed")
        print("PASS: local scheduler jobs drained")
        print("PASS: sync and clock controls reported not wired yet")
        processes = (a._process, b._process)

    _check(all(p.returncode is not None for p in processes) and not run.root.exists(), "successful teardown leaked a process or profile")
    print("PASS: both processes exited and temporary profiles were removed")

    diagnostics = StringIO()
    deliberate_failure = RuntimeError("intentional smoke failure")
    try:
        with redirect_stderr(diagnostics), Harness(binary, timeout=timeout) as failed:
            processes = (failed.a._process, failed.b._process)
            raise deliberate_failure
    except BaseException as error:
        if error is not deliberate_failure:
            print(diagnostics.getvalue(), end="", file=sys.stderr)
            raise
    _check(str(failed.root) in diagnostics.getvalue(), "failure teardown omitted the log directory")
    _check(all(p.returncode is not None for p in processes), "failure teardown leaked a process")
    _check(all(core.log.is_file() for core in failed.cores.values()), "failure teardown lost stderr logs")
    shutil.rmtree(failed.root)
    print("PASS: a failing scenario stopped both processes and retained their stderr logs")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--core", required=True, type=Path, help="krnl-serve built with --features test-identities")
    parser.add_argument("--timeout", type=float, default=30, help="startup and request timeout in seconds")
    args = parser.parse_args()
    try:
        smoke(args.core, args.timeout)
    except (HarnessError, AssertionError, OSError, ValueError) as error:
        print(f"sync harness: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
