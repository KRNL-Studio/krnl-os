#!/usr/bin/env python3
"""Operate the workstation's copy-on-write Ubuntu guests."""

import argparse
import base64
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path.home() / "krnl-build/ci"
VOLUME = ROOT / "vol"
CONTROL = ROOT / "control"
LOGS = ROOT / "logs"
CONSOLE_LOG_COUNT = 20
CONSOLE_LOG_BYTES = 4 * 1024**2
# The Ubuntu images. Each is booted by the guest of the same name, and 24.04's by the release guest too.
IMAGES = ("2204", "2404", "2604")
# Each guest the host runs, one at a time per guest (krnl-ci-vm@<name>.service): the image it boots, the
# labels its runner takes and its role. A build guest takes any job the gate admits. The release guest
# takes only a release tag's or main's jobs (job-gate.sh), and never gets the build cache disk.
GUESTS = {
    "2204": {"image": "2204", "labels": ("krnl-2204", "krnl-linux"), "role": "build"},
    "2404": {"image": "2404", "labels": ("krnl-2404", "krnl-linux"), "role": "build"},
    "2604": {"image": "2604", "labels": ("krnl-2604", "krnl-linux"), "role": "build"},
    "release": {"image": "2404", "labels": ("krnl-release",), "role": "release"},
}
REPO_SLUG = "KRNL-Studio/krnl-os"
REPO = f"https://github.com/{REPO_SLUG}"
API = "https://api.github.com"
# The host's own GitHub token, which registers each guest for one job. It stays on the host: no guest
# ever sees it. A fine-grained token for KRNL-Studio/krnl-os only, with the repository permission
# "Administration: Read and write", which GitHub requires to register and remove a runner.
TOKEN_FILE = Path.home() / ".config/krnl-ci/github-token"
# The repository's own runner group, "Default".
RUNNER_GROUP = 1
# Tries to register a guest before the service gives up and systemd starts it again (RestartSec).
REGISTER_TRIES = 5
# GitHub asks a client at its rate limit to wait; wait as asked, up to this long, before trying again.
LIMIT_WAIT_MAX = 900
# A token GitHub refuses: wait this long before the service stops and systemd starts it again, so the
# guests do not ask every 12 seconds with a token that cannot work. A stop cuts the wait short.
REFUSED_WAIT = 300
RESERVE = 60 * 1024**3
# 50 GiB, grown from 35 on 26 November 2026 to hold the build caches (CACHE_GIB). Its largest use
# (three images, two job overlays and the caches, about 45 GiB) still leaves the SSD over RESERVE.
CAP = 53_687_091_200
# Each build guest's cache disk (sccache, Cargo's registry and git checkouts, npm's cache), in GiB.
# It outlives the job; a guest runs one job at a time, so it has one writer. 2604 runs most jobs.
# The release guest has none: nothing another job wrote reaches a job that holds release secrets.
CACHE_GIB = {"2204": 4, "2404": 6, "2604": 6}
# Two vCPUs per guest, two guests admitted at once. Four were tried on 25 November 2026: with both
# slots busy the workstation's 4 cores (8 threads) were the limit, so jobs were no faster (a cold
# side-by-side build 11.5 minutes against 10.6) while the desktop's CPU pressure rose tenfold.
GUEST_CPUS = 2
# The Rust workspace runs on 26.04. Leave 1.5 GiB above its RAM for QEMU and host I/O. The release
# guest only signs and publishes what the builds made.
GUEST_MEMORY_MIB = {"2204": 5632, "2404": 5632, "2604": 8192, "release": 4096}
RUNNER_VERSION = "2.338.2"
RUNNER_SHA256 = "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"
# The job-started hook that refuses a pull request from a fork (job-gate.sh). Install it beside this
# file. Each guest gets it at boot, so the images need not be rebuilt; without it no guest starts.
JOB_GATE = Path(__file__).resolve().with_name("job-gate.sh")
NETWORK = "version: 2\nethernets:\n  ci:\n    match:\n      macaddress: '52:54:00:72:01:01'\n    dhcp4: true\n"
BOOTSTRAP = """#!/bin/sh
set -eu
# A guest that cannot start its runner switches itself off, so the host registers a new one instead of
# leaving the label with no listener. (The runner's own unit switches the guest off when it stops.)
trap 'if [ "$?" -ne 0 ]; then echo "krnl-ci: the runner could not start" >&2; systemctl poweroff --force --force; fi' EXIT
install -d -m 700 /run/krnl-ci-seed
mount -o ro LABEL=CIDATA /run/krnl-ci-seed
# This guest's runner registration, made by the host for this guest alone. GitHub takes it back after
# one job. The listener's start removes the file; the job runs as ci with sudo, so it could still find
# the registration in the runner's own files, but by then it is good for this one job only.
install -d -o ci -g ci -m 700 /run/krnl-ci-jit
install -o ci -g ci -m 600 /run/krnl-ci-seed/jit-config /run/krnl-ci-jit/config
umount /run/krnl-ci-seed
# The seed wrote this guest's role. job-gate.sh reads it beside itself.
role=$(cat /usr/local/lib/krnl-ci/krnl-ci-role)
case "$role" in
  build | release) ;;
  *) echo "krnl-ci: unknown guest role" >&2; exit 1 ;;
esac
install -d /etc/systemd/system/krnl-actions-runner.service.d
cat > /usr/local/lib/krnl-ci/listen-once <<'EOF'
#!/bin/sh
set -eu
cd /opt/actions-runner
# The runner reads its registration from this variable and removes it from its environment, so the
# job's steps do not inherit it.
ACTIONS_RUNNER_INPUT_JITCONFIG=$(cat /run/krnl-ci-jit/config)
export ACTIONS_RUNNER_INPUT_JITCONFIG
rm -f /run/krnl-ci-jit/config
exec ./run.sh
EOF
chmod 755 /usr/local/lib/krnl-ci/listen-once
cat > /etc/systemd/system/krnl-actions-runner.service.d/listen.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/local/lib/krnl-ci/listen-once
EOF
# Give the listener time to report completion and exit. If it stays offline and holds the slot,
# force the disposable guest off after 30 seconds.
umask 022
install -d -o ci -g ci -m 700 /run/krnl-ci-done
cat > /usr/local/lib/krnl-ci/job-done.sh <<'EOF'
#!/bin/sh
sync
exec touch /run/krnl-ci-done/job
EOF
chmod 755 /usr/local/lib/krnl-ci/job-done.sh
cat > /usr/local/lib/krnl-ci/poweroff-after-job.sh <<'EOF'
#!/bin/sh
attempt=0
while [ "$attempt" -lt 15 ]; do
  # A failed process lookup must leave the completion grace period in place.
  pgrep -x Runner.Listener >/dev/null || [ "$?" -ne 1 ] || break
  sleep 2
  attempt=$((attempt + 1))
done
rm -f /var/cache/krnl-ci/Runner_*.log
# Kept for the next job's diagnosis, less any line about the registration, which the cache must not hold.
for log in /opt/actions-runner/_diag/Runner_*.log; do
  [ -f "$log" ] && grep -iv 'jitconfig' "$log" > "/var/cache/krnl-ci/${log##*/}"
done
sync
exec systemctl poweroff --force --force
EOF
chmod 755 /usr/local/lib/krnl-ci/poweroff-after-job.sh
cat > /etc/systemd/system/krnl-actions-runner.service.d/job-done.conf <<'EOF'
[Service]
Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/lib/krnl-ci/job-done.sh
EOF
# The seed wrote job-gate.sh. It refuses a pull request from a fork, then runs the image's job-start.sh.
test -x /usr/local/lib/krnl-ci/job-gate.sh
cat > /etc/systemd/system/krnl-actions-runner.service.d/job-gate.conf <<'EOF'
[Service]
Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/krnl-ci/job-gate.sh
EOF
# A release tag's build on a build guest starts from empty caches on this guest's own disk, so nothing
# an earlier job left on the cache disk reaches it. job-gate.sh runs this, as root, before any step.
cat > /usr/local/lib/krnl-ci/drop-cache.sh <<'EOF'
#!/bin/sh
set -eu
for dir in /home/ci/.cargo/registry /home/ci/.cargo/git /var/cache/krnl-ci; do
  while mountpoint -q "$dir"; do umount "$dir"; done
done
if findmnt -rn -S LABEL=KRNLCACHE >/dev/null; then
  echo "krnl-ci: the build cache is still mounted" >&2
  exit 1
fi
for dir in sccache npm cargo-registry cargo-git; do install -d -o ci -g ci "/var/cache/krnl-ci/$dir"; done
EOF
chmod 755 /usr/local/lib/krnl-ci/drop-cache.sh
cat > /etc/systemd/system/krnl-ci-done.path <<'EOF'
[Path]
PathExists=/run/krnl-ci-done/job
EOF
cat > /etc/systemd/system/krnl-ci-done.service <<'EOF'
[Service]
Type=oneshot
ExecStart=/usr/local/lib/krnl-ci/poweroff-after-job.sh
EOF
# The build cache disk, when the host attached one (CACHE_GIB). The guest is switched off without
# unmounting it, so check it first, and start it empty if it cannot be repaired: it is only a cache.
# Jobs get it through the runner's environment. Any failure here leaves them building as before.
cache_disk() {
  disk=$(blkid -L KRNLCACHE) || return 0
  e2fsck -p "$disk" >/dev/null 2>&1 || [ $? -lt 4 ] || mkfs.ext4 -q -F -m 0 -L KRNLCACHE -E root_owner=1000:1000 "$disk"
  install -d /var/cache/krnl-ci
  mount -o noatime,nosuid,nodev "$disk" /var/cache/krnl-ci || return 1
  # npm's cache and Cargo's registry have no size limit of their own: past 85% full, start them over.
  if [ "$(df --output=pcent /var/cache/krnl-ci | tail -1 | tr -dc 0-9)" -gt 85 ]; then
    rm -rf /var/cache/krnl-ci/npm /var/cache/krnl-ci/cargo-registry /var/cache/krnl-ci/cargo-git
  fi
  # An earlier job owned this disk: take its entries as plain folders, never as links to elsewhere.
  for dir in sccache npm cargo-registry cargo-git; do
    if [ -L "/var/cache/krnl-ci/$dir" ] || { [ -e "/var/cache/krnl-ci/$dir" ] && [ ! -d "/var/cache/krnl-ci/$dir" ]; }; then
      rm -f "/var/cache/krnl-ci/$dir"
    fi
    install -d -o ci -g ci "/var/cache/krnl-ci/$dir" || return 1
  done
  install -d -o ci -g ci /home/ci/.cargo /home/ci/.cargo/registry /home/ci/.cargo/git || return 1
  mount --bind /var/cache/krnl-ci/cargo-registry /home/ci/.cargo/registry || return 1
  mount --bind /var/cache/krnl-ci/cargo-git /home/ci/.cargo/git || return 1
  # sccache keeps two thirds of the disk and evicts the oldest past that.
  size=$(df -BM --output=size /var/cache/krnl-ci | tail -1 | tr -dc 0-9)
  {
    printf '[Service]\\n'
    printf 'Environment=npm_config_cache=/var/cache/krnl-ci/npm\\n'
    if [ -x /usr/local/bin/sccache ]; then
      printf 'Environment=RUSTC_WRAPPER=/usr/local/bin/sccache SCCACHE_DIR=/var/cache/krnl-ci/sccache\\n'
      printf 'Environment=SCCACHE_CACHE_SIZE=%sM SCCACHE_IGNORE_SERVER_IO_ERROR=1\\n' $((size * 2 / 3))
    fi
  } > /etc/systemd/system/krnl-actions-runner.service.d/cache.conf
}
# The release guest never mounts a cache disk, even if one were attached.
if [ "$role" = build ]; then
  cache_disk || rm -f /etc/systemd/system/krnl-actions-runner.service.d/cache.conf
fi
# The image's runner unit says CARGO_BUILD_JOBS=2. Follow the CPUs this guest was given (GUEST_CPUS
# below) instead, so the image need not be rebuilt if that changes.
cat > /etc/systemd/system/krnl-actions-runner.service.d/cpus.conf <<EOF
[Service]
Environment=CARGO_BUILD_JOBS=$(nproc)
EOF
systemctl daemon-reload
systemctl start krnl-ci-done.path
systemctl --no-block start krnl-actions-runner.service
"""


def run(*args, **options):
    return subprocess.run(args, check=True, **options)


def free_space():
    return shutil.disk_usage(ROOT).free


def require_volume(*, for_job=True):
    if not os.path.ismount(VOLUME):
        raise RuntimeError("CI quota volume is not mounted")
    if (ROOT / "ci.ext4").stat().st_size != CAP:
        raise RuntimeError("CI quota volume has an unexpected size")
    if for_job and free_space() < RESERVE:
        raise RuntimeError("CI stops below 60 GiB free on the workstation SSD")


def paths(name):
    stem = f"job-{name}"
    image = GUESTS[name]["image"]
    return {
        "base": VOLUME / f"images/ubuntu-{image}.qcow2",
        "ready": VOLUME / f"images/ubuntu-{image}.ready",
        "disk": VOLUME / f"staging/{stem}.qcow2",
        "seed": VOLUME / f"staging/{stem}.iso",
        "cloud": VOLUME / f"staging/{stem}-user.yml",
        "meta": VOLUME / f"staging/{stem}-meta.yml",
        "network": VOLUME / f"staging/{stem}-net.yml",
        "jit": VOLUME / f"staging/{stem}-jit",
        "qmp": CONTROL / f"{stem}-qmp.sock",
        "admit": CONTROL / f"{stem}-admit.sock",
        "known": CONTROL / f"{stem}-hosts",
        # Only a build guest has one (CACHE_GIB).
        "cache": VOLUME / f"cache/ubuntu-{name}.img" if name in CACHE_GIB else None,
    }


def prune(paths_for_guest):
    for key in ("disk", "seed", "cloud", "meta", "network", "jit", "qmp", "admit", "known"):
        paths_for_guest[key].unlink(missing_ok=True)


def seed(paths_for_guest, name, config):
    p = paths_for_guest
    gate = JOB_GATE.read_bytes()
    role = base64.b64encode(f"{GUESTS[name]['role']}\n".encode()).decode()
    p["cloud"].write_text(
        "#cloud-config\nwrite_files:\n"
        "  - path: /usr/local/sbin/krnl-ci-bootstrap\n    permissions: '0700'\n    encoding: b64\n"
        f"    content: {base64.b64encode(BOOTSTRAP.encode()).decode()}\n"
        "  - path: /usr/local/lib/krnl-ci/job-gate.sh\n    permissions: '0755'\n    encoding: b64\n"
        f"    content: {base64.b64encode(gate).decode()}\n"
        "  - path: /usr/local/lib/krnl-ci/krnl-ci-role\n    permissions: '0644'\n    encoding: b64\n"
        f"    content: {role}\n"
        "runcmd:\n  - [ /usr/local/sbin/krnl-ci-bootstrap ]\n"
    )
    p["meta"].write_text(f"instance-id: krnl-ci-job-{name}\nlocal-hostname: krnl-{name}\n")
    p["network"].write_text(NETWORK)
    p["jit"].write_text(config)
    run("xorriso", "-as", "mkisofs", "-quiet", "-volid", "CIDATA", "-joliet", "-rock", "-graft-points",
        "-output", p["seed"], f"user-data={p['cloud']}", f"meta-data={p['meta']}",
        f"network-config={p['network']}", f"jit-config={p['jit']}", stdout=subprocess.DEVNULL)


class GitHubError(RuntimeError):
    def __init__(self, status, message, *, limited=False, wait=None):
        super().__init__(message)
        self.status = status
        self.limited = limited  # GitHub's rate limit, not the token's permissions
        self.wait = wait  # the seconds GitHub asked for, when it said


def rate_limit_wait(error, body, now):
    """How long GitHub asks a client at its rate limit to wait (None if it did not say), or False when
    the answer is not about a rate limit. GitHub answers 403 or 429, with headers or a message saying so."""
    if error.code not in (403, 429):
        return False
    headers = error.headers or {}
    retry, remaining, reset = (headers.get(name) for name in
                               ("Retry-After", "X-RateLimit-Remaining", "X-RateLimit-Reset"))
    if not (error.code == 429 or retry is not None or remaining == "0" or b"rate limit" in body.lower()):
        return False
    try:
        if retry is not None:
            return int(retry)
        if remaining == "0" and reset is not None:
            return int(reset) - int(now)
    except ValueError:
        pass
    return None


def read_token(path=TOKEN_FILE):
    """The host's GitHub token. Refuse one other users could read, so it never travels further."""
    try:
        info = path.stat()
    except FileNotFoundError:
        raise RuntimeError(
            f"no GitHub token at {path}. Each guest is registered for one job with a fine-grained token for "
            f"{REPO_SLUG} only, with the repository permission Administration: Read and write. Save it there "
            "with mode 600"
        ) from None
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError(f"{path} must belong to this user and be readable by no one else (chmod 600)")
    token = path.read_text().strip()
    if not token or any(char.isspace() for char in token):
        raise RuntimeError(f"{path} must hold one GitHub token and nothing else")
    return token


def github_api(token, *, opener=urllib.request.urlopen, clock=time.time):
    """A function that calls GitHub's REST API with the host's token and returns the parsed reply."""

    def call(method, path, body=None):
        headers = {"Accept": "application/vnd.github+json", "Authorization": f"Bearer {token}",
                   "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "krnl-ci-runner"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(API + path, data=data, method=method, headers=headers)
        try:
            with opener(request, timeout=30) as response:
                reply = response.read()
        except urllib.error.HTTPError as error:
            try:
                body = error.read(4096) or b""
            except (OSError, http.client.HTTPException):
                body = b""
            wait = rate_limit_wait(error, body, clock())
            if wait is not False:
                raise GitHubError(error.code, f"GitHub's rate limit was reached for {method} {path}",
                                  limited=True, wait=wait) from None
            raise GitHubError(error.code, f"GitHub answered {error.code} to {method} {path}") from None
        except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
            reason = getattr(error, "reason", error)
            raise GitHubError(None, f"GitHub could not be reached for {method} {path}: {reason}") from None
        try:
            return json.loads(reply) if reply else None
        except ValueError:
            raise GitHubError(None, f"GitHub's reply to {method} {path} is not JSON") from None

    return call


def without_updates(encoded):
    """The registration with self-update turned off, as `config.sh --disableupdate` did: each guest keeps
    the runner version checked into its image (RUNNER_VERSION). Anything unexpected passes unchanged,
    and the runner then updates itself as GitHub asks."""
    try:
        files = json.loads(base64.b64decode(encoded, validate=True))
        settings = json.loads(base64.b64decode(files[".runner"], validate=True))
        if not isinstance(settings, dict):
            raise ValueError("not an object")
        for key in [key for key in settings if key.lower() == "disableupdate"]:
            del settings[key]
        settings["disableUpdate"] = True
        files[".runner"] = base64.b64encode(json.dumps(settings).encode()).decode()
        return base64.b64encode(json.dumps(files).encode()).decode()
    except (ValueError, KeyError, TypeError) as error:
        print(f"ci-runner: left the registration's update setting as GitHub made it ({type(error).__name__})",
              file=sys.stderr, flush=True)
        return encoded


class Registrar:
    """Registers a guest's runner for one job (GitHub's just-in-time runner configuration) and removes
    the registration once the guest is gone. The configuration lets one runner take one job; GitHub
    deletes the runner when that job ends, so nothing a job can read from its guest is any use after it.
    """

    def __init__(self, name, api, *, sleep=time.sleep, clock=time.time, stopping=lambda: False):
        self.name = name
        self.api = api
        self.sleep = sleep
        self.clock = clock
        self.stopping = stopping
        self.pattern = re.compile(rf"krnl-{re.escape(name)}-[0-9]+-[0-9a-f]{{6}}")

    def runner_name(self):
        return f"krnl-{self.name}-{int(self.clock())}-{os.urandom(3).hex()}"

    def create(self):
        """Returns the new runner's id and its configuration for `run.sh`."""
        labels = ["self-hosted", "Linux", "X64", *GUESTS[self.name]["labels"]]
        problem = "no attempt was made"
        for attempt in range(REGISTER_TRIES):
            if self.stopping():
                raise RuntimeError(f"krnl-{self.name}: stopping before the guest was registered")
            name = self.runner_name()
            try:
                reply = self.api("POST", f"/repos/{REPO_SLUG}/actions/runners/generate-jitconfig",
                                 {"name": name, "runner_group_id": RUNNER_GROUP, "labels": labels,
                                  "work_folder": "_work"})
            except GitHubError as error:
                if error.limited:
                    problem = str(error)
                    if attempt + 1 < REGISTER_TRIES:
                        self.sleep(min(max(error.wait or 60, 1), LIMIT_WAIT_MAX))
                    continue
                if error.status in (401, 403, 404):
                    self.sleep(REFUSED_WAIT)
                    raise RuntimeError(
                        f"krnl-{self.name}: {error}. The token in {TOKEN_FILE} must be a fine-grained token for "
                        f"{REPO_SLUG} with the repository permission Administration: Read and write"
                    ) from None
                if error.status == 409:
                    problem = f"{error} (the name {name} is taken)"
                    continue
                if error.status == 422:
                    self.sleep(REFUSED_WAIT)
                    raise RuntimeError(f"krnl-{self.name}: {error}: GitHub refused the runner's settings") from None
                problem = str(error)
                if attempt + 1 < REGISTER_TRIES:
                    self.sleep(min(5 * 2**attempt, 60))
                continue
            runner = reply.get("runner") if isinstance(reply, dict) else None
            config = reply.get("encoded_jit_config") if isinstance(reply, dict) else None
            if (not isinstance(runner, dict) or not isinstance(runner.get("id"), int) or
                    not isinstance(config, str) or not config):
                raise RuntimeError(f"krnl-{self.name}: GitHub's registration reply is not what was expected")
            print(f"krnl-{self.name}: registered {name} (runner {runner['id']}) for one job", flush=True)
            return runner["id"], without_updates(config)
        raise RuntimeError(f"krnl-{self.name}: could not register a runner after {REGISTER_TRIES} tries: {problem}")

    def remove(self, runner_id):
        """Removes a registration. It never raises: GitHub removes a runner itself after its job, and
        sweep() takes any that are left the next time this guest starts."""
        try:
            self.api("DELETE", f"/repos/{REPO_SLUG}/actions/runners/{runner_id}")
            print(f"krnl-{self.name}: removed runner {runner_id}", flush=True)
        except GitHubError as error:
            if error.status == 404:
                return  # GitHub removed it when its job ended
            print(f"krnl-{self.name}: could not remove runner {runner_id} yet: {error}", file=sys.stderr, flush=True)

    def sweep(self):
        """Removes this guest's earlier registrations that are offline: a guest the host stopped, or
        one that stopped with the host, before its runner took a job. It never raises."""
        try:
            page = 1
            stale = []
            while True:
                reply = self.api("GET", f"/repos/{REPO_SLUG}/actions/runners?per_page=100&page={page}")
                runners = reply.get("runners") if isinstance(reply, dict) else None
                if not isinstance(runners, list):
                    raise GitHubError(None, "GitHub's list of runners is not what was expected")
                stale += [runner["id"] for runner in runners
                          if isinstance(runner, dict) and isinstance(runner.get("id"), int) and
                          isinstance(runner.get("name"), str) and self.pattern.fullmatch(runner["name"]) and
                          runner.get("status") == "offline"]
                if len(runners) < 100:
                    break
                page += 1
        except GitHubError as error:
            print(f"krnl-{self.name}: could not list old registrations: {error}", file=sys.stderr, flush=True)
            return
        for runner_id in stale:
            self.remove(runner_id)


def powerdown(path):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        client.connect(str(path))
        with client.makefile("rwb") as stream:
            json.loads(stream.readline())
            for command in ("qmp_capabilities", "system_powerdown"):
                stream.write(json.dumps({"execute": command}).encode() + b"\n")
                stream.flush()
                while "event" in (reply := json.loads(stream.readline())):
                    pass
                if "error" in reply:
                    raise RuntimeError(f"QEMU refused {command}")


def shutdown(process, path):
    if process.poll() is None:
        try:
            powerdown(path)
            process.wait(timeout=60)
        except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


@contextlib.contextmanager
def console_log(name):
    LOGS.mkdir(mode=0o700, exist_ok=True)
    with contextlib.ExitStack() as stack:
        with (LOGS / ".rotate.lock").open("a") as rotation:
            fcntl.flock(rotation, fcntl.LOCK_EX)
            path = LOGS / f"job-{time.time_ns()}-{name}-console.log"
            log = stack.enter_context(path.open("x+b", buffering=0))
            fcntl.flock(log, fcntl.LOCK_EX)
            logs = sorted(LOGS.glob("job-*-console.log"))
            excess = len(logs) - CONSOLE_LOG_COUNT
            for old in logs:
                if excess <= 0:
                    break
                with old.open("rb") as previous:
                    try:
                        fcntl.flock(previous, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        continue
                    old.unlink()
                excess -= 1
        yield log


def capture_console(output, log):
    # Keep the newest serial output if a guest is noisy. Write as it arrives so
    # the log survives an abrupt guest or host process exit.
    try:
        while chunk := output.read1(65536):
            if log.tell() + len(chunk) > CONSOLE_LOG_BYTES:
                log.seek(-CONSOLE_LOG_BYTES // 2, os.SEEK_END)
                tail = log.read()
                log.seek(0)
                log.write(tail)
                log.truncate()
            log.write(chunk)
    except OSError as error:
        print(f"ci-runner: console capture failed: {error}", file=sys.stderr)
        # Keep draining the pipe so a failed log write cannot block QEMU.
        with open(os.devnull, "wb") as sink:
            shutil.copyfileobj(output, sink)


@contextlib.contextmanager
def lock(path, *, shared=False, what):
    with path.open("a") as file:
        try:
            fcntl.flock(file, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError(f"{what} is in use") from None
        yield


def qemu_argv(name, p, disk, *, listening):
    network = "user,model=virtio-net-pci,mac=52:54:00:72:01:01"
    if not listening:
        network += f",hostfwd=tcp:127.0.0.1:{31000 + int(name)}-:22"
    argv = [
        "qemu-system-x86_64", "-machine", "pc,accel=kvm", "-smbios", "type=1,serial=ds=nocloud",
        "-cpu", "host", "-smp", str(GUEST_CPUS), "-m", str(GUEST_MEMORY_MIB[name]),
        "-display", "none", "-serial", "stdio" if listening else "none",
        "-nodefaults", "-monitor", "none", "-no-reboot",
        "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
        "-qmp", f"unix:{p['qmp']},server=on,wait=off", "-nic", network,
        "-drive", f"file={disk},if=virtio,format=qcow2,cache=writeback",
        "-device", "virtio-serial-pci", "-chardev", f"socket,id=admit,path={p['admit']},server=on,wait=off",
        "-device", "virtserialport,chardev=admit,name=krnl-ci-admit",
    ]
    if listening:
        argv.extend(["-drive", f"file={p['seed']},if=virtio,format=raw,readonly=on"])
        if p["cache"] is not None and p["cache"].is_file():
            argv.extend(["-drive", f"file={p['cache']},if=virtio,format=raw,cache=writeback"])
    return argv


def ready_to_listen():
    """What a listening guest needs from this computer, checked before GitHub is asked for anything."""
    if not os.access("/dev/kvm", os.R_OK | os.W_OK):
        raise RuntimeError("/dev/kvm is not available to this user")
    if shutil.which("xorriso") is None:
        raise RuntimeError("xorriso is not installed")
    if not JOB_GATE.is_file():
        raise RuntimeError(f"{JOB_GATE} is missing: install job-gate.sh beside ci-runner.py")


@contextlib.contextmanager
def guest(name, *, registrar=None, maintenance=False):
    """A guest from its image. With a registrar it listens for one job; without, it is a maintenance
    guest reached over SSH (on the image itself with maintenance=True, else on a throwaway overlay)."""
    require_volume()
    listening = registrar is not None
    p = paths(name)
    image = GUESTS[name]["image"]
    if not p["ready"].is_file() or not p["base"].is_file():
        raise RuntimeError(f"Ubuntu {image} has not been prepared")

    # One guest per name at a time. A listening guest's overlay reads the image, so changing an image
    # waits until no guest uses it, the release guest included.
    with contextlib.ExitStack() as stack:
        stack.enter_context(lock(CONTROL / f"{name}.lock", what=f"krnl-{name}"))
        stack.enter_context(lock(CONTROL / f"image-{image}.lock", shared=not maintenance,
                                 what=f"Ubuntu {image}'s image (stop its guests first)"))
        prune(p)
        process = None
        capture = None
        runner = None
        try:
            # Every step on this computer that could fail comes before the registration, so a guest that
            # cannot start does not spend GitHub's API on each restart.
            disk = p["base"] if maintenance else p["disk"]
            if not maintenance:
                run("qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", p["base"], disk)
            argv = qemu_argv(name, p, disk, listening=listening)
            if listening:
                ready_to_listen()
                registrar.sweep()
                runner, config = registrar.create()
                seed(p, name, config)
                p["jit"].unlink()
                log = stack.enter_context(console_log(name))
                print(f"krnl-{name} serial console: {log.name}", flush=True)
                process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
                stack.enter_context(process.stdout)
                capture = threading.Thread(target=capture_console, args=(process.stdout, log))
                capture.start()
            else:
                process = subprocess.Popen(argv)
            yield process, p
        finally:
            if process is not None:
                shutdown(process, p["qmp"])
            if capture is not None:
                capture.join()
                print(f"krnl-{name} QEMU exited with status {process.returncode}", flush=True)
            prune(p)
            if runner is not None:
                registrar.remove(runner)
                # On a stop, leave the rest to the next start's sweep, within systemd's stop timeout.
                if not registrar.stopping():
                    registrar.sweep()


def broker(path, ended):
    # Hold the lease until the guest exits, even if a test closes or reopens the virtual port.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(1)
        while not ended.is_set():
            try:
                client.connect(str(path))
                break
            except (FileNotFoundError, ConnectionRefusedError):
                ended.wait(0.25)
        else:
            return
        while not ended.is_set():
            try:
                if client.recv(1) != b"J":
                    return
                break
            except TimeoutError:
                continue
        while not ended.is_set():
            if free_space() >= RESERVE:
                for number in (1, 2):
                    with (CONTROL / f"slot-{number}.lock").open("a") as slot:
                        try:
                            fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            continue
                        client.sendall(b"Y")
                        ended.wait()
                        return
            ended.wait(2)


def serve(name, api=None):
    ended = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: ended.set())
    registrar = Registrar(name, api or github_api(read_token()), sleep=ended.wait, stopping=ended.is_set)
    with guest(name, registrar=registrar) as (process, p):
        stopped = threading.Event()
        slots = threading.Thread(target=broker, args=(p["admit"], stopped), daemon=True)
        slots.start()
        try:
            while process.poll() is None and not ended.wait(0.5):
                pass
        finally:
            shutdown(process, p["qmp"])
            stopped.set()
            slots.join()


def ssh_command(image, path):
    return ("ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR",
            "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=4", "-o", f"UserKnownHostsFile={path}",
            "-p", str(31000 + int(image)), "-i", str(VOLUME / "staging/guest-proof-key"), "ci@127.0.0.1")


def connect_guest(process, image, path):
    command = ssh_command(image, path)
    for _ in range(150):
        if process.poll() is not None:
            raise RuntimeError(f"Ubuntu {image} guest exited while starting")
        result = subprocess.run((*command, "true"), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode == 0:
            return command
        time.sleep(2)
    raise RuntimeError(f"Ubuntu {image} SSH did not start")


def check_runner(command):
    version = run(*command, "/opt/actions-runner/bin/Runner.Listener --version",
                  stdout=subprocess.PIPE, text=True).stdout.strip()
    if version != RUNNER_VERSION:
        raise RuntimeError(f"guest runner is {version}; expected {RUNNER_VERSION}")
    return version


def refresh(image):
    archive = VOLUME / f"staging/actions-runner-linux-x64-{RUNNER_VERSION}.tar.gz"
    with archive.open("rb") as data:
        digest = hashlib.file_digest(data, "sha256").hexdigest()
        if digest != RUNNER_SHA256:
            raise RuntimeError("runner archive checksum differs")
        data.seek(0)
        with guest(image, maintenance=True) as (process, p):
            command = connect_guest(process, image, p["known"])
            run(*command, "tar -xzf - -C /opt/actions-runner", stdin=data)
            version = check_runner(command)
    print(f"krnl-{image}: verified Runner.Listener {version}")


def make_cache(name):
    # A sparse ext4 image: it takes room on the volume only as the guest fills it.
    p = paths(name)
    if p["cache"] is None:
        raise RuntimeError(f"krnl-{name} has no build cache")
    if p["cache"].exists():
        print(f"krnl-{name}: {p['cache']} is already there")
        return
    p["cache"].parent.mkdir(mode=0o700, exist_ok=True)
    pending = p["cache"].with_suffix(".new")
    with pending.open("wb") as image:
        image.truncate(CACHE_GIB[name] * 1024**3)
    run("mkfs.ext4", "-q", "-F", "-m", "0", "-L", "KRNLCACHE", "-E", "root_owner=1000:1000", pending)
    pending.replace(p["cache"])
    print(f"krnl-{name}: made a {CACHE_GIB[name]} GiB build cache")


def bake(image, toolchain, targets):
    # Changes the base image itself, so its guests must be stopped: guest() takes the image's lock.
    script = Path(__file__).with_name("bake-guest.sh").read_bytes()
    with guest(image, maintenance=True) as (process, p):
        command = connect_guest(process, image, p["known"])
        run(*command, shlex.join(("sudo", "bash", "-s", "--", toolchain, *targets)), input=script)
    print(f"krnl-{image}: baked Rust {toolchain} and sccache into the image")


def check_token(api=None):
    """Proves the token can do what the guests need: list runners, register one and remove it. The
    registration made here has a label no workflow names, and is removed at once."""
    api = api or github_api(read_token())
    needs = (f"The token in {TOKEN_FILE} must be a fine-grained token for {REPO_SLUG} "
             "with the repository permission Administration: Read and write")
    try:
        reply = api("GET", f"/repos/{REPO_SLUG}/actions/runners?per_page=100&page=1")
    except GitHubError as error:
        raise RuntimeError(f"{error}. {needs}") from None
    for runner in reply.get("runners", []) if isinstance(reply, dict) else []:
        print(f"{runner.get('name')}: {runner.get('status')}{' (busy)' if runner.get('busy') else ''}")
    name = f"krnl-token-check-{int(time.time())}-{os.urandom(3).hex()}"
    try:
        made = api("POST", f"/repos/{REPO_SLUG}/actions/runners/generate-jitconfig",
                   {"name": name, "runner_group_id": RUNNER_GROUP, "labels": ["krnl-token-check"],
                    "work_folder": "_work"})
    except GitHubError as error:
        if error.limited:
            raise RuntimeError(f"{error}. Try again once the limit has passed.") from None
        raise RuntimeError(f"{error}. The token can list runners but not register one. {needs}") from None
    runner = made.get("runner") if isinstance(made, dict) else None
    runner_id = runner.get("id") if isinstance(runner, dict) else None
    if not isinstance(runner_id, int):
        raise RuntimeError(f"GitHub's reply did not name the runner {name}: remove it on GitHub if it is listed")
    try:
        api("DELETE", f"/repos/{REPO_SLUG}/actions/runners/{runner_id}")
    except GitHubError as error:
        raise RuntimeError(f"{error}. Remove the runner {name} on GitHub. {needs}") from None
    print(f"The token can list, register and remove {REPO_SLUG}'s runners.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "start", "stop", "check-token", "prune", "serve",
                                            "wait-volume", "refresh", "cache", "bake"))
    # serve: a guest (GUESTS). refresh, cache and bake: an Ubuntu image (IMAGES).
    parser.add_argument("guest", nargs="?", choices=tuple(GUESTS))
    # bake: the Rust toolchain (krnl/rust-toolchain.toml's channel), then any extra targets.
    parser.add_argument("toolchain", nargs="?")
    parser.add_argument("targets", nargs="*")
    args = parser.parse_args()
    os.umask(0o077)
    CONTROL.mkdir(mode=0o700, exist_ok=True)
    if args.command in ("refresh", "cache", "bake") and args.guest not in IMAGES:
        parser.error(f"{args.command} requires an Ubuntu label: {', '.join(IMAGES)}")

    if args.command == "serve":
        if not args.guest:
            parser.error("serve requires a guest")
        serve(args.guest)
    elif args.command == "wait-volume":
        for _ in range(40):
            if os.path.ismount(VOLUME):
                require_volume(for_job=False)
                return
            time.sleep(0.25)
        raise RuntimeError("CI quota mount did not start")
    elif args.command == "refresh":
        refresh(args.guest)
    elif args.command == "cache":
        with lock(CONTROL / f"{args.guest}.lock", what=f"krnl-{args.guest}"):
            make_cache(args.guest)
    elif args.command == "bake":
        if not args.toolchain:
            parser.error("bake requires an Ubuntu label and a Rust toolchain")
        bake(args.guest, args.toolchain, args.targets)
    elif args.command == "check-token":
        check_token()
    elif args.command == "start":
        read_token()
        run("systemctl", "--user", "start", "krnl-ci-volume.service")
        require_volume()
        for image in IMAGES:
            p = paths(image)
            if not p["ready"].is_file():
                raise RuntimeError(f"Ubuntu {image} needs a prepared image")
        run("systemctl", "--user", "enable", "--now", "krnl-ci.target")
    elif args.command == "stop":
        run("systemctl", "--user", "disable", "--now", "krnl-ci.target")
        run("systemctl", "--user", "stop", "krnl-ci-volume.service")
    elif args.command == "status":
        run("df", "-h", ROOT)
        print(f"GitHub token: {'present' if TOKEN_FILE.is_file() else f'missing ({TOKEN_FILE})'}")
        if os.path.ismount(VOLUME):
            run("df", "-h", VOLUME)
            for image in IMAGES:
                print(f"Ubuntu {image}: prepared={paths(image)['ready'].is_file()}")
        else:
            print("CI volume is stopped")
        run("systemctl", "--user", "list-units", "--all", "krnl-ci*.service", "krnl-ci.target", "--no-pager")
    elif args.command == "prune":
        mounted = os.path.ismount(VOLUME)
        if not mounted:
            run("systemctl", "--user", "start", "krnl-ci-volume.service")
        try:
            require_volume(for_job=False)
            for name in GUESTS:
                with (CONTROL / f"{name}.lock").open("a") as held:
                    try:
                        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        continue
                    prune(paths(name))
            run("df", "-h", VOLUME)
        finally:
            if not mounted:
                run("systemctl", "--user", "stop", "krnl-ci-volume.service")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        if isinstance(error, subprocess.CalledProcessError):
            # In particular, never echo a command whose input holds a credential.
            print(f"ci-runner action failed (exit {error.returncode})", file=sys.stderr)
        else:
            print(f"ci-runner: {error}", file=sys.stderr)
        sys.exit(1)
