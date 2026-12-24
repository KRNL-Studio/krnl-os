#!/usr/bin/env python3
"""Operate the workstation's copy-on-write Ubuntu guests."""

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path.home() / "krnl-build/ci"
VOLUME = ROOT / "vol"
CONTROL = ROOT / "control"
LOGS = ROOT / "logs"
CONSOLE_LOG_COUNT = 20
CONSOLE_LOG_BYTES = 4 * 1024**2
RELEASES = ("2204", "2404", "2604")
REPO = "https://github.com/KRNL-Studio/krnl-os"
RESERVE = 60 * 1024**3
# 50 GiB, grown from 35 on 26 November 2026 to hold the build caches (CACHE_GIB). Its largest use
# (three images, two job overlays and the caches, about 45 GiB) still leaves the SSD over RESERVE.
CAP = 53_687_091_200
# Each release's build cache disk (sccache, Cargo's registry and git checkouts, npm's cache), in GiB.
# It outlives the job; a release runs one guest at a time, so it has one writer. 2604 runs most jobs.
CACHE_GIB = {"2204": 4, "2404": 6, "2604": 6}
# Two vCPUs per guest, two guests admitted at once. Four were tried on 25 November 2026: with both
# slots busy the workstation's 4 cores (8 threads) were the limit, so jobs were no faster (a cold
# comparison build 11.5 minutes against 10.6) while the desktop's CPU pressure rose tenfold.
GUEST_CPUS = 2
# The Rust workspace runs on 26.04. Leave 1.5 GiB above its RAM for QEMU and host I/O.
GUEST_MEMORY_MIB = {"2204": 5632, "2404": 5632, "2604": 8192}
RUNNER_VERSION = "2.338.2"
RUNNER_SHA256 = "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"
# The job-started hook that refuses a pull request from a fork (job-gate.sh). Install it beside this
# file. Each guest gets it at boot, so the images need not be rebuilt; without it no guest starts.
JOB_GATE = Path(__file__).resolve().with_name("job-gate.sh")
# What the gate runs next, where a job waits for a slot. Install it beside this file too. Each guest gets
# it at boot in place of its image's copy, and without it that copy waits and gives no reason.
JOB_START = JOB_GATE.with_name("job-start.sh")
NETWORK = "version: 2\nethernets:\n  ci:\n    match:\n      macaddress: '52:54:00:72:01:01'\n    dhcp4: true\n"
# Ubuntu's own updates. A guest lasts one job and starts from the same image each time, so they are always
# due: they start at some point in its first hour and hold the package lock for longer than a job waits.
# They are masked before systemd starts its timers. provision-guest.sh turns them off in a new image, but
# an image made before it did so still has them on.
BACKGROUND_UPDATES = ("apt-daily.timer", "apt-daily-upgrade.timer", "apt-daily.service",
                      "apt-daily-upgrade.service", "unattended-upgrades.service")
BOOTSTRAP = """#!/bin/sh
set -eu
install -d -m 700 /run/krnl-ci-seed
mount -o ro LABEL=CIDATA /run/krnl-ci-seed
cd /opt/actions-runner
umask 077
tar -xf /run/krnl-ci-seed/runner-state.tar .runner .credentials .credentials_rsaparams
chown ci:ci .runner .credentials .credentials_rsaparams
umount /run/krnl-ci-seed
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
cp /opt/actions-runner/_diag/Runner_*.log /var/cache/krnl-ci/ 2>/dev/null
sync
exec systemctl poweroff --force --force
EOF
chmod 755 /usr/local/lib/krnl-ci/poweroff-after-job.sh
install -d /etc/systemd/system/krnl-actions-runner.service.d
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
  for dir in sccache npm cargo-registry cargo-git; do install -d -o ci -g ci "/var/cache/krnl-ci/$dir" || return 1; done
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
cache_disk || rm -f /etc/systemd/system/krnl-actions-runner.service.d/cache.conf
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


def paths(release):
    stem = f"job-{release}"
    return {
        "base": VOLUME / f"images/ubuntu-{release}.qcow2",
        "ready": VOLUME / f"images/ubuntu-{release}.ready",
        "state": VOLUME / f"state/krnl-{release}.tar",
        "disk": VOLUME / f"staging/{stem}.qcow2",
        "seed": VOLUME / f"staging/{stem}.iso",
        "cloud": VOLUME / f"staging/{stem}-user.yml",
        "meta": VOLUME / f"staging/{stem}-meta.yml",
        "network": VOLUME / f"staging/{stem}-net.yml",
        "qmp": CONTROL / f"{stem}-qmp.sock",
        "admit": CONTROL / f"{stem}-admit.sock",
        "known": CONTROL / f"{stem}-hosts",
        "cache": VOLUME / f"cache/ubuntu-{release}.img",
    }


def prune(paths_for_guest):
    for key in ("disk", "seed", "cloud", "meta", "network", "qmp", "admit", "known"):
        paths_for_guest[key].unlink(missing_ok=True)


def seed(paths_for_guest, release):
    import base64

    p = paths_for_guest
    gate = JOB_GATE.read_bytes()
    start = "" if not JOB_START.is_file() else (
        "  - path: /usr/local/lib/krnl-ci/job-start.sh\n    permissions: '0755'\n    encoding: b64\n"
        f"    content: {base64.b64encode(JOB_START.read_bytes()).decode()}\n"
    )
    p["cloud"].write_text(
        "#cloud-config\nwrite_files:\n"
        "  - path: /usr/local/sbin/krnl-ci-bootstrap\n    permissions: '0700'\n    encoding: b64\n"
        f"    content: {base64.b64encode(BOOTSTRAP.encode()).decode()}\n"
        "  - path: /usr/local/lib/krnl-ci/job-gate.sh\n    permissions: '0755'\n    encoding: b64\n"
        f"    content: {base64.b64encode(gate).decode()}\n"
        f"{start}"
        f"bootcmd:\n  - [ systemctl, mask, --now, {', '.join(BACKGROUND_UPDATES)} ]\n"
        "runcmd:\n  - [ /usr/local/sbin/krnl-ci-bootstrap ]\n"
    )
    p["meta"].write_text(f"instance-id: krnl-ci-job-{release}\nlocal-hostname: krnl-{release}\n")
    p["network"].write_text(NETWORK)
    run("xorriso", "-as", "mkisofs", "-quiet", "-volid", "CIDATA", "-joliet", "-rock", "-graft-points",
        "-output", p["seed"], f"user-data={p['cloud']}", f"meta-data={p['meta']}",
        f"network-config={p['network']}", f"runner-state.tar={p['state']}", stdout=subprocess.DEVNULL)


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
def console_log(release):
    LOGS.mkdir(mode=0o700, exist_ok=True)
    with contextlib.ExitStack() as stack:
        with (LOGS / ".rotate.lock").open("a") as rotation:
            fcntl.flock(rotation, fcntl.LOCK_EX)
            path = LOGS / f"job-{time.time_ns()}-{release}-console.log"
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
def guest(release, *, listening=False, maintenance=False):
    require_volume()
    p = paths(release)
    if not p["ready"].is_file() or not p["base"].is_file():
        raise RuntimeError(f"Ubuntu {release} has not been prepared")
    if listening and not p["state"].is_file():
        raise RuntimeError(f"krnl-{release} has not been registered")

    with (CONTROL / f"{release}.lock").open("a") as lock, contextlib.ExitStack() as stack:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prune(p)
        process = None
        capture = None
        try:
            disk = p["base"] if maintenance else p["disk"]
            if not maintenance:
                run("qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", p["base"], disk)
            network = "user,model=virtio-net-pci,mac=52:54:00:72:01:01"
            if not listening:
                network += f",hostfwd=tcp:127.0.0.1:{31000 + int(release)}-:22"
            argv = [
                "qemu-system-x86_64", "-machine", "pc,accel=kvm", "-smbios", "type=1,serial=ds=nocloud",
                "-cpu", "host", "-smp", str(GUEST_CPUS), "-m", str(GUEST_MEMORY_MIB[release]),
                "-display", "none", "-serial", "stdio" if listening else "none",
                "-nodefaults", "-monitor", "none", "-no-reboot",
                "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
                "-qmp", f"unix:{p['qmp']},server=on,wait=off", "-nic", network,
                "-drive", f"file={disk},if=virtio,format=qcow2,cache=writeback",
                "-device", "virtio-serial-pci", "-chardev", f"socket,id=admit,path={p['admit']},server=on,wait=off",
                "-device", "virtserialport,chardev=admit,name=krnl-ci-admit",
            ]
            if listening:
                seed(p, release)
                argv.extend(["-drive", f"file={p['seed']},if=virtio,format=raw,readonly=on"])
                if p["cache"].is_file():
                    argv.extend(["-drive", f"file={p['cache']},if=virtio,format=raw,cache=writeback"])
                log = stack.enter_context(console_log(release))
                print(f"Ubuntu {release} serial console: {log.name}", flush=True)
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
                print(f"Ubuntu {release} QEMU exited with status {process.returncode}", flush=True)
            prune(p)


def take_slot():
    """An open lock on a free slot, or None when both are taken."""
    for number in (1, 2):
        slot = (CONTROL / f"slot-{number}.lock").open("a")
        try:
            fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return slot
        except BlockingIOError:
            slot.close()
    return None


def broker(release, path, ended):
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
        asked = b""
        while not ended.is_set():
            try:
                asked = client.recv(2)
                break
            except TimeoutError:
                continue
        if asked[:1] != b"J":
            return
        # Say why a job waits, once for each reason: here with the figures, and to the guest as one
        # letter that job-start.sh turns into a line of the job's public log. A guest that asked with J
        # alone reads the first letter as the answer, so it gets only that.
        told = None
        while not ended.is_set():
            free = free_space()
            slot = take_slot() if free >= RESERVE else None
            if slot:
                with slot:
                    if told:
                        print(f"krnl-{release}: the waiting job has a slot now", flush=True)
                    client.sendall(b"Y")
                    ended.wait()
                return
            reason = b"S" if free >= RESERVE else b"D"
            if reason != told:
                told = reason
                why = "both build slots are taken" if reason == b"S" else (
                    f"{free / 1024**3:.1f} GiB is free on the workstation SSD, and jobs start at "
                    f"{RESERVE // 1024**3} GiB")
                print(f"krnl-{release}: a job is waiting: {why}", flush=True)
                if asked == b"JW":
                    client.sendall(reason)
            ended.wait(2)


def serve(release):
    ended = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: ended.set())
    with guest(release, listening=True) as (process, p):
        stopped = threading.Event()
        slots = threading.Thread(target=broker, args=(release, p["admit"], stopped), daemon=True)
        slots.start()
        try:
            while process.poll() is None and not ended.wait(0.5):
                pass
        finally:
            shutdown(process, p["qmp"])
            stopped.set()
            slots.join()


def ssh_command(release, path):
    return ("ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "LogLevel=ERROR",
            "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=4", "-o", f"UserKnownHostsFile={path}",
            "-p", str(31000 + int(release)), "-i", str(VOLUME / "staging/guest-proof-key"), "ci@127.0.0.1")


def connect_guest(process, release, path):
    command = ssh_command(release, path)
    for _ in range(150):
        if process.poll() is not None:
            raise RuntimeError(f"Ubuntu {release} guest exited while starting")
        result = subprocess.run((*command, "true"), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode == 0:
            return command
        time.sleep(2)
    raise RuntimeError(f"Ubuntu {release} SSH did not start")


def check_runner(command):
    version = run(*command, "/opt/actions-runner/bin/Runner.Listener --version",
                  stdout=subprocess.PIPE, text=True).stdout.strip()
    if version != RUNNER_VERSION:
        raise RuntimeError(f"guest runner is {version}; expected {RUNNER_VERSION}")
    return version


def refresh(release):
    archive = VOLUME / f"staging/actions-runner-linux-x64-{RUNNER_VERSION}.tar.gz"
    with archive.open("rb") as data:
        digest = hashlib.file_digest(data, "sha256").hexdigest()
        if digest != RUNNER_SHA256:
            raise RuntimeError("runner archive checksum differs")
        data.seek(0)
        with guest(release, maintenance=True) as (process, p):
            command = connect_guest(process, release, p["known"])
            run(*command, "tar -xzf - -C /opt/actions-runner", stdin=data)
            version = check_runner(command)
    print(f"krnl-{release}: verified Runner.Listener {version}")


def make_cache(release):
    # A sparse ext4 image: it takes room on the volume only as the guest fills it.
    p = paths(release)
    if p["cache"].exists():
        print(f"krnl-{release}: {p['cache']} is already there")
        return
    p["cache"].parent.mkdir(mode=0o700, exist_ok=True)
    pending = p["cache"].with_suffix(".new")
    with pending.open("wb") as image:
        image.truncate(CACHE_GIB[release] * 1024**3)
    run("mkfs.ext4", "-q", "-F", "-m", "0", "-L", "KRNLCACHE", "-E", "root_owner=1000:1000", pending)
    pending.replace(p["cache"])
    print(f"krnl-{release}: made a {CACHE_GIB[release]} GiB build cache")


def bake(release, toolchain, targets):
    # Changes the base image itself, so its guest must be stopped: guest() takes the release's lock.
    script = Path(__file__).with_name("bake-guest.sh").read_bytes()
    with guest(release, maintenance=True) as (process, p):
        command = connect_guest(process, release, p["known"])
        run(*command, shlex.join(("sudo", "bash", "-s", "--", toolchain, *targets)), input=script)
    print(f"krnl-{release}: baked Rust {toolchain} and sccache into the image")


def register():
    if subprocess.run(("systemctl", "--user", "is-active", "--quiet", "krnl-ci.target")).returncode == 0:
        raise RuntimeError("stop the runners before registering")
    token = sys.stdin.readline().strip()
    if not token:
        raise RuntimeError("supply the repository registration token on standard input")
    run("systemctl", "--user", "start", "krnl-ci-volume.service")
    for release in RELEASES:
        state = paths(release)["state"]
        if state.exists():
            continue
        with guest(release) as (process, p):
            command = connect_guest(process, release, p["known"])
            check_runner(command)
            options = shlex.join(("--unattended", "--disableupdate", "--url", REPO,
                                 "--name", f"krnl-{release}-rog", "--labels", f"krnl-{release},krnl-linux",
                                 "--work", "_work", "--replace"))
            code = f'cd /opt/actions-runner && read -r token && ./config.sh {options} --token "$token"'
            run(*command, f"bash -c {shlex.quote(code)}", input=(token + "\n").encode(),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            data = run(*command, "tar -C /opt/actions-runner -cf - .runner .credentials .credentials_rsaparams",
                       stdout=subprocess.PIPE).stdout
            pending = state.with_suffix(".new")
            pending.write_bytes(data)
            pending.replace(state)
        print(f"Registered krnl-{release}-rog")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("status", "start", "stop", "register", "prune", "serve", "wait-volume",
                                            "refresh", "cache", "bake"))
    parser.add_argument("release", nargs="?", choices=RELEASES)
    # bake: the Rust toolchain (krnl/rust-toolchain.toml's channel), then any extra targets.
    parser.add_argument("toolchain", nargs="?")
    parser.add_argument("targets", nargs="*")
    args = parser.parse_args()
    os.umask(0o077)
    CONTROL.mkdir(mode=0o700, exist_ok=True)

    if args.command == "serve":
        if not args.release:
            parser.error("serve requires an Ubuntu label")
        serve(args.release)
    elif args.command == "wait-volume":
        for _ in range(40):
            if os.path.ismount(VOLUME):
                require_volume(for_job=False)
                return
            time.sleep(0.25)
        raise RuntimeError("CI quota mount did not start")
    elif args.command == "refresh":
        if not args.release:
            parser.error("refresh requires an Ubuntu label")
        refresh(args.release)
    elif args.command == "cache":
        if not args.release:
            parser.error("cache requires an Ubuntu label")
        with (CONTROL / f"{args.release}.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            make_cache(args.release)
    elif args.command == "bake":
        if not args.release or not args.toolchain:
            parser.error("bake requires an Ubuntu label and a Rust toolchain")
        bake(args.release, args.toolchain, args.targets)
    elif args.command == "register":
        register()
    elif args.command == "start":
        run("systemctl", "--user", "start", "krnl-ci-volume.service")
        require_volume()
        for release in RELEASES:
            p = paths(release)
            if not p["ready"].is_file() or not p["state"].is_file():
                raise RuntimeError(f"krnl-{release} needs a prepared image and registration")
        run("systemctl", "--user", "enable", "--now", "krnl-ci.target")
    elif args.command == "stop":
        run("systemctl", "--user", "disable", "--now", "krnl-ci.target")
        run("systemctl", "--user", "stop", "krnl-ci-volume.service")
    elif args.command == "status":
        run("df", "-h", ROOT)
        if os.path.ismount(VOLUME):
            run("df", "-h", VOLUME)
            for release in RELEASES:
                p = paths(release)
                print(f"krnl-{release}: prepared={p['ready'].is_file()} registered={p['state'].is_file()}")
        else:
            print("CI volume is stopped")
        run("systemctl", "--user", "list-units", "--all", "krnl-ci*.service", "krnl-ci.target", "--no-pager")
    elif args.command == "prune":
        mounted = os.path.ismount(VOLUME)
        if not mounted:
            run("systemctl", "--user", "start", "krnl-ci-volume.service")
        try:
            require_volume(for_job=False)
            for release in RELEASES:
                with (CONTROL / f"{release}.lock").open("a") as lock:
                    try:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        continue
                    prune(paths(release))
            run("df", "-h", VOLUME)
        finally:
            if not mounted:
                run("systemctl", "--user", "stop", "krnl-ci-volume.service")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        if isinstance(error, subprocess.CalledProcessError):
            # In particular, never echo a failed registration command or any input to it.
            print(f"ci-runner action failed (exit {error.returncode})", file=sys.stderr)
        else:
            print(f"ci-runner: {error}", file=sys.stderr)
        sys.exit(1)
