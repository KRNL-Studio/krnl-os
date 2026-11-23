#!/usr/bin/env python3
"""Host-local control process for a single G5 fixture profile.

The stdio channel carries control requests only. Application data between
hosts must use the native sync endpoint.
"""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import select
import subprocess
import sys
import time
from types import SimpleNamespace
from urllib.parse import urlsplit


sys.dont_write_bytecode = True
ROG_ROOT = Path("/mnt/rog-data/Media/krnl-build/m-g5")


class FixtureError(Exception):
    pass


class Peer:
    def __init__(self, scratch, core, side, relay):
        self.scratch = scratch
        self.core = core
        self.side = side
        self.relay = relay
        runtime = Path.home() / ".cache/m-g5" / scratch.parent.name / scratch.name if side == "rog" else scratch
        self.profile = runtime / "profile"
        self.profile.mkdir(mode=0o700, parents=True)
        self.db = self.profile / "krnl.db"
        self.keys = (secrets.token_hex(32), secrets.token_hex(32))
        self.token = secrets.token_urlsafe(32)
        self.generation = 0
        self.cancelled = False
        self.process = None
        self.port = None

    def start(self, timeout):
        if self.process:
            raise FixtureError("fixture core already running")
        self.generation += 1
        announcement = self.profile / "launch.json"
        args = [str(self.core), "--db", str(self.db), "--key-hex", self.keys[0],
                "--device-root-hex", self.keys[1], "--port", "0", "--token", self.token,
                "--name", f"G5 {self.side}", "--email", f"g5-{self.side}@example.test"]
        settings = {
            "HOME": str(self.profile), "TMPDIR": str(self.profile),
            "PATH": "/usr/bin:/bin", "KRNL_SYNC_ROLLOUT": "1",
            "RUST_LOG": ("warn,krnl_store::schema=info,krnl_api::sync_control=debug,krnl_sync::net::framing=debug,"
                         "krnl_api::sync_host::blobs=debug,"
                         "iroh::_events::path::selected=debug"),
        }
        if self.relay:
            settings["KRNL_SYNC_RELAY_ONLY"] = "1"
        log = self.scratch / f"serve-{self.generation}.stderr.log"
        command = ["setsid", "nohup", *args] if self.side == "rog" else args
        with announcement.open("wb") as stdout, log.open("wb") as stderr:
            self.process = subprocess.Popen(command, cwd=self.profile, env=settings,
                                            stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                                            start_new_session=self.side != "rog")
        with (self.scratch / "core.pids").open("a") as record:
            print(f"{self.generation} {self.process.pid}", file=record)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if select.select([sys.stdin], [], [], 0)[0]:
                self.cancelled = True
                raise FixtureError("startup cancelled by the controller")
            if self.process.poll() is not None:
                raise FixtureError(f"core exited during launch, generation {self.generation}")
            line = announcement.read_bytes().splitlines()
            if line:
                try:
                    url = urlsplit(json.loads(line[0])["url"])
                except (KeyError, ValueError):
                    time.sleep(0.1)
                    continue
                if url.hostname != "127.0.0.1" or not url.port:
                    raise FixtureError("core advertised a non-loopback control endpoint")
                self.port = url.port
                announcement.unlink()
                _, health = self.request("GET", "/api/health")
                if not json.loads(health).get("ok"):
                    raise FixtureError("core failed its health check")
                return {"generation": self.generation, "pid": self.process.pid}
            time.sleep(0.1)
        raise FixtureError(f"core failed to announce its loopback HTTP port within {timeout:g}s")

    def stop(self):
        if self.process is None:
            return None
        process, self.process = self.process, None
        self.port = None
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=12)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        with (self.scratch / "core.pids").open("a") as record:
            print(f"stopped {process.pid} {process.returncode}", file=record)
        return {"pid": process.pid, "exit_code": process.returncode}

    def request(self, method, path, body=None, headers=None, timeout=20, request_id=False):
        if not self.port or self.process.poll() is not None:
            raise FixtureError("fixture core is down")
        authorization = {"Authorization": f"Bearer {self.token}", **(headers or {})}
        if isinstance(body, (dict, list)):
            authorization["Content-Type"] = "application/json"
            body = json.dumps(body, allow_nan=False).encode()
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.request(method, path, body, authorization)
            with connection.getresponse() as response:
                result = (response.status, response.read())
                return (*result, response.getheader("X-Request-Id")) if request_id else result
        finally:
            connection.close()

    def upload(self, doc, size, marker, timeout):
        deadline = time.monotonic() + timeout

        def send(method, path, body=None, headers=None, *, request_id=False):
            left = deadline - time.monotonic()
            if left <= 0:
                raise FixtureError(f"local attachment upload exceeded {timeout:g}s")
            return self.request(method, path, body, headers, timeout=left, request_id=request_id)

        # Generate independent deterministic bytes at the source, without a fixture file or SSH transfer.
        payload = hashlib.shake_256(marker.encode()).digest(size)
        digest = hashlib.sha256(payload).hexdigest()
        code, raw, request_id = send("POST", "/api/attachments/start", {
            "docId": doc, "name": f"{marker}.bin", "contentType": "application/octet-stream",
            "size": size, "sha256": digest,
        }, request_id=True)
        if code != 200:
            observed = time.time_ns()
            receipt = {
                "body": raw.decode("utf-8", errors="replace"), "http": code,
                "request_id": request_id, "observed_unix_ns": observed, "bytes": size,
            }
            try:
                status_http, state = self.request("POST", "/api/sync", {"action": "status"}, timeout=2)
                status = json.loads(state)
                status.pop("recoveryWords", None)
                receipt.update(sync_status_http=status_http, sync_status=status, sync_status_unix_ns=time.time_ns())
            except (OSError, http.client.HTTPException, ValueError, AttributeError, FixtureError) as error:
                receipt.update(sync_status_error=type(error).__name__, sync_status_unix_ns=time.time_ns())
            name = f"attachment-start-{observed}.json"
            (self.scratch / name).write_text(json.dumps(receipt, indent=2) + "\n")
            active = (receipt.get("sync_status", {}).get("status") or {}).get("state")
            raise FixtureError(f"attachment start HTTP {code}, request {request_id or 'unknown'}, "
                               f"sync state {active!r}, receipt {self.side}-{name}")
        started = json.loads(raw)
        prefix = f"/api/attachments/{started['uploadId']}"
        headers = {"X-Atlas-Upload-Key": started["uploadKey"], "Content-Type": "application/octet-stream"}
        chunk = started["chunkBytes"]
        for offset in range(0, size, chunk):
            code, _ = send("PUT", f"{prefix}/chunk/{offset // chunk}", payload[offset:offset + chunk], headers)
            if code != 200:
                raise FixtureError(f"attachment chunk {offset // chunk} HTTP {code}")
        code, raw = send("POST", f"{prefix}/finish", headers=headers)
        if code != 200:
            raise FixtureError(f"attachment finish HTTP {code}")
        return {"file": json.loads(raw)["storageId"], "size": size, "sha256": digest}

    def download(self, storage):
        code, raw = self.request("POST", "/api/rpc", {"calls": [
            {"kind": "query", "path": "filesAccess:read", "args": {"storageId": storage}},
        ]})
        if code != 200:
            return {"rpc_status": code}
        result, = json.loads(raw)["results"]
        if result.get("status") != "success":
            return {"rpc_error": result.get("errorData", {}).get("code", "unknown")}
        value = result.get("value")
        if not value or not value.get("url"):
            return {"visible": bool(value), "ready": False}
        url = urlsplit(value["url"])
        if url.netloc and (url.hostname != "127.0.0.1" or url.port != self.port):
            raise FixtureError("attachment pointed outside its local fixture")
        path = url.path + (f"?{url.query}" if url.query else "")
        code, payload = self.request("GET", path)
        if code != 200:
            return {"http": code}
        return {"ready": True, "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest()}

    def admission_sample(self, timeout, workspace=None, issue=None):
        probes = {"status": ("/api/sync", {"action": "status"})}
        if workspace:
            for name, path, args in (
                ("user", "users:me", {}),
                ("project", "workspaces:get", {"workspaceId": workspace}),
                ("issue", "issues:get", {"issueId": issue}),
            ):
                probes[name] = ("/api/rpc", {"calls": [{"kind": "query", "path": path, "args": args}]})

        def read(probe):
            path, body = probe
            try:
                code, raw = self.request("POST", path, body, timeout=timeout)
                observed = time.time_ns()
                payload = json.loads(raw)
                if code != 200:
                    return {"error": payload.get("error", f"HTTP {code}")}
                if path == "/api/rpc":
                    reply, = payload["results"]
                    if reply["status"] != "success":
                        return {"error": reply.get("errorData", {}).get("code", "RPC error")}
                    payload = reply.get("value")
                else:
                    payload = payload["status"]
                return {"at_unix_ns": observed, "value": payload}
            except (OSError, http.client.HTTPException, ValueError, KeyError, FixtureError) as error:
                return {"error": type(error).__name__}

        with ThreadPoolExecutor(max_workers=len(probes)) as pool:
            return dict(zip(probes, pool.map(read, probes.values())))

    def dispatch(self, command, args):
        if command == "http":
            status, body = self.request(**args)
            value = json.loads(body) if body else None
            if args["path"] == "/api/sync" and isinstance(value, dict):
                value.pop("recoveryWords", None)
            return [status, value]
        if command == "start":
            return self.start(**args)
        if command == "stop":
            return self.stop()
        if command == "upload":
            return self.upload(**args)
        if command == "download":
            return self.download(**args)
        if command == "admission_sample":
            return self.admission_sample(**args)
        if command == "profile_state":
            from profile_state import ProfileState

            probe = self.core.with_name("profile-probe")
            if not probe.is_file():
                raise FixtureError("the fixture core has no adjacent read-only profile probe")
            fixture = SimpleNamespace(name=self.side, db=self.db, _key=self.keys[0])
            return ProfileState(probe, {self.side: self.keys[1]}).sample(fixture, timeout=15)
        if command == "clock":
            return time.time_ns()
        if command == "evidence":
            logs = list(self.scratch.glob("serve-*.stderr.log")) + list(self.scratch.glob("attachment-start-*.json"))
            pid_file = self.scratch / "core.pids"
            if pid_file.is_file():
                logs.append(pid_file)
            return {file.name: file.read_text(errors="replace") for file in sorted(logs)}
        raise FixtureError("unknown fixture command")

    def clean(self):
        self.stop()
        if self.side != "rog":
            return
        # The workstation lane requires removal of the generated fixture profile.
        for directory, dirs, files in os.walk(self.profile, topdown=False, followlinks=False):
            folder = Path(directory)
            for name in files + [name for name in dirs if (folder / name).is_symlink()]:
                (folder / name).unlink()
            folder.rmdir()


def main():
    scratch, binary, side, relay = sys.argv[1:]
    os.umask(0o077)
    scratch, binary = Path(scratch).resolve(strict=True), Path(binary).resolve(strict=True)
    if side not in ("mac", "rog"):
        raise FixtureError("unknown fixture host")
    if side == "rog":
        cache = (Path.home() / ".cache/m-g5").resolve()
        if ROG_ROOT not in scratch.parents or all(root not in binary.parents for root in (ROG_ROOT, cache)):
            raise FixtureError("ROG logs or binary were outside the assigned roots")
    fixture = Peer(scratch, binary, side, relay == "1")
    try:
        for line in sys.stdin:
            request = json.loads(line)
            if request["command"] == "end":
                break
            try:
                result = fixture.dispatch(request["command"], request["args"])
                answer = {"value": result}
            except FixtureError as error:
                answer = {"error": str(error)}
            except Exception as error:
                # Never write an RPC body, bearer, setup artifact or signed URL to a log.
                answer = {"error": type(error).__name__}
            if fixture.cancelled:
                break
            print(json.dumps(answer), flush=True)
    finally:
        fixture.clean()


if __name__ == "__main__":
    main()
