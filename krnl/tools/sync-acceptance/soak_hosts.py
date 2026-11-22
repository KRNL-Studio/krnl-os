"""Coordinator-side ownership and G5 control with bounded SSH calls."""

import json
import os
from contextlib import suppress
from pathlib import Path
import select
import shlex
import subprocess
import sys
import time

import g5

TOOLS = Path(__file__).resolve().parents[1]
PEER = TOOLS / "sync-acceptance" / "soak_peer.py"


class Interrupted(RuntimeError):
    pass


def remote(command):
    return [*g5.SSH[:-1], "-o", "ServerAliveCountMax=2", g5.SSH[-1], shlex.join(command)]


class Host(g5.Client):
    def __init__(self, side, settings, loopback, startup_timeout):
        self.side = side
        self.startup_timeout = startup_timeout
        prefix = [sys.executable, str(PEER)]
        if side == "rog":
            prefix = ["python3", f"{settings['remote_tools']}/sync-acceptance/soak_peer.py"]
        self.prefix = prefix
        self.settings = settings
        self.loopback = loopback
        self.process = None

    def command(self, action):
        argv = [*self.prefix, action, *(self.settings[key] for key in ("profile", "logs", "core", "probe", "queue_probe")),
                self.side, str(int(self.loopback))]
        return remote(argv) if self.side == "rog" else argv

    def inspect(self):
        try:
            answer = subprocess.check_output(self.command("inspect"), text=True, timeout=60)
        except (OSError, subprocess.SubprocessError) as error:
            raise Interrupted(f"{self.side} fixture binary or probe could not be inspected") from error
        return json.loads(answer)

    def request(self, command, **args):
        try:
            self.process.stdin.write((json.dumps({"command": command, "args": args}, allow_nan=False) + "\n").encode())
            self.process.stdin.flush()
            return self.receive(command, args.get("timeout", 22) + 12)
        except OSError as error:
            raise Interrupted(f"{self.side} control channel closed during {command}") from error

    def receive(self, command, timeout=30):
        chunks = bytearray()
        limit = time.monotonic() + timeout
        fd = self.process.stdout.fileno()
        while True:
            if not select.select([fd], [], [], max(0, limit - time.monotonic()))[0]:
                raise Interrupted(f"{self.side} control channel timed out during {command}")
            block = os.read(fd, 65536)
            if not block:
                raise Interrupted(f"{self.side} control channel exited during {command}")
            chunks.extend(block)
            if chunks.endswith(b"\n"):
                break
            if time.monotonic() >= limit:
                raise Interrupted(f"{self.side} incomplete control response during {command}")
        answer = json.loads(chunks)
        if "error" in answer:
            error = answer["error"]
            if error in {"TimeoutError", "ConnectionError", "ConnectionResetError",
                         "ConnectionRefusedError", "RemoteDisconnected", "BrokenPipeError"}:
                raise Interrupted(f"{self.side} local API became unavailable during {command}: {error}")
            raise g5.CheckError(f"{self.side} {command}: {error}")
        return answer["value"]

    def open(self):
        if self.process is not None:
            return
        self.process = subprocess.Popen(self.command("run"), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL)
        self.receive("ownership")

    def start(self, relay=False):
        self.open()
        if not self.request("alive")["expected_down"]:
            return
        self.request("start", timeout=self.startup_timeout, relay=relay)

    def restart(self, relay=False):
        self.request("stop")
        self.start(relay)

    def disconnect(self):
        if self.process is None:
            return
        channel, self.process = self.process, None
        # Closing a buffered pipe can retry the write which discovered the SSH loss.
        with suppress(BrokenPipeError):
            channel.stdin.close()
        try:
            channel.wait(timeout=4)
        except subprocess.TimeoutExpired:
            channel.terminate()
            try:
                channel.wait(timeout=4)
            except subprocess.TimeoutExpired:
                channel.kill()
                channel.wait()
        channel.stdout.close()

    def request_stop(self):
        try:
            subprocess.run(self.command("stop"), check=True, timeout=55, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
        except subprocess.SubprocessError as error:
            raise Interrupted(f"{self.side} stop not confirmed") from error
        finally:
            self.disconnect()

    def tick(self):
        alive = self.request("alive")
        if not alive["running"] and not alive["expected_down"]:
            raise g5.CheckError(f"{self.side} core exited unexpectedly")


def remote_paths(run_id):
    root = f"/mnt/rog-data/Media/krnl-build/m-soak/{run_id}"
    return root, f"{root}/tools"


def stage_remote(run_id):
    # Only sources needed for the inherited G5 import graph, copied into this lane.
    root, remote_tools = remote_paths(run_id)
    files = sorted((TOOLS / "sync-acceptance").glob("*.py"))
    sources = [*files, *sorted(TOOLS.glob("sync-*.py"))]
    command = [
        "mkdir -p --", shlex.quote(f"{remote_tools}/sync-acceptance"), shlex.quote(f"{root}/rog"),
        '"$HOME/.cache/m-soak"', "&&", "tar -xf - -C", shlex.quote(remote_tools),
    ]
    argv = [*g5.SSH, " ".join(command)]
    pack = ["tar", "--format", "ustar", "-cf", "-", "-C", str(TOOLS), *(str(p.relative_to(TOOLS)) for p in sources)]
    payload = subprocess.check_output(pack, timeout=20)
    subprocess.run(argv, input=payload, check=True, timeout=45)
