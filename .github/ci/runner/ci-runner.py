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
RELEASES = ("2204", "2404", "2604")
REPO = "https://github.com/KRNL-Studio/krnl-os"
RESERVE = 60 * 1024**3
CAP = 37_580_963_840
# The tests are CPU bound: with two CPUs a guest ran flat out while half the host sat idle. Four
# vCPUs per guest, two admitted at once, fill the 8 threads only when the host has nothing else to
# do; krnl-ci-vm@.service caps each guest and gives way to the desktop under contention.
GUEST_CPUS = 4
# A guest admitted to a job grows from about 1.5 GiB idle to its 6.2 GiB cap. Admit one only with
# 6 GiB available, so even while a guest from the last job is still powering off (see released),
# the workstation keeps over 1 GiB available. Otherwise the job waits, as it did for the slot.
ADMIT_MEMORY = 6 * 1024**3
RUNNER_VERSION = "2.338.2"
RUNNER_SHA256 = "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40"
NETWORK = "version: 2\nethernets:\n  ci:\n    match:\n      macaddress: '52:54:00:72:01:01'\n    dhcp4: true\n"
BOOTSTRAP = """#!/bin/sh
set -eu
install -d -m 700 /run/krnl-ci-seed
mount -o ro LABEL=CIDATA /run/krnl-ci-seed
cd /opt/actions-runner
umask 077
tar -xf /run/krnl-ci-seed/runner-state.tar .runner .credentials .credentials_rsaparams
chown ci:ci .runner .credentials .credentials_rsaparams
umount /run/krnl-ci-seed
# One job, then power off even if the runner does not exit after it: twice the listener stayed up,
# offline and holding its slot, after a job of a few seconds. The job-completed hook marks the job
# done; a minute later the disposable guest is switched off outright. The runner has reported the
# job within a second or two of the hook, and the guest never exited sooner than this timer, so every
# job paid the wait: it was three minutes.
umask 022
install -d -o ci -g ci -m 700 /run/krnl-ci-done
# It also tells the host's slot broker the job is over (D on the admission port), so the next job
# need not wait out that minute. A failure there must not fail the job.
cat > /usr/local/lib/krnl-ci/job-done.sh <<'EOF'
#!/bin/sh
timeout 5 sh -c 'printf D > /dev/virtio-ports/krnl-ci-admit' 2>/dev/null || true
exec touch /run/krnl-ci-done/job
EOF
chmod 755 /usr/local/lib/krnl-ci/job-done.sh
install -d /etc/systemd/system/krnl-actions-runner.service.d
cat > /etc/systemd/system/krnl-actions-runner.service.d/job-done.conf <<'EOF'
[Service]
Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/lib/krnl-ci/job-done.sh
EOF
cat > /etc/systemd/system/krnl-ci-done.path <<'EOF'
[Path]
PathExists=/run/krnl-ci-done/job
EOF
cat > /etc/systemd/system/krnl-ci-done.service <<'EOF'
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'sleep 60; exec systemctl poweroff --force --force'
EOF
# The image's runner unit says CARGO_BUILD_JOBS=2, from when guests had two CPUs. Follow the CPUs
# this guest was given (GUEST_CPUS below), so the image need not be rebuilt when that changes.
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


def memory_available():
    with open("/proc/meminfo") as meminfo:
        for line in meminfo:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
    return 0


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
    }


def prune(paths_for_guest):
    for key in ("disk", "seed", "cloud", "meta", "network", "qmp", "admit", "known"):
        paths_for_guest[key].unlink(missing_ok=True)


def seed(paths_for_guest, release):
    import base64

    p = paths_for_guest
    p["cloud"].write_text(
        "#cloud-config\nwrite_files:\n"
        "  - path: /usr/local/sbin/krnl-ci-bootstrap\n    permissions: '0700'\n    encoding: b64\n"
        f"    content: {base64.b64encode(BOOTSTRAP.encode()).decode()}\n"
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
def guest(release, *, listening=False, maintenance=False):
    require_volume()
    p = paths(release)
    if not p["ready"].is_file() or not p["base"].is_file():
        raise RuntimeError(f"Ubuntu {release} has not been prepared")
    if listening and not p["state"].is_file():
        raise RuntimeError(f"krnl-{release} has not been registered")

    with (CONTROL / f"{release}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prune(p)
        process = None
        try:
            disk = p["base"] if maintenance else p["disk"]
            if not maintenance:
                run("qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", p["base"], disk)
            network = "user,model=virtio-net-pci,mac=52:54:00:72:01:01"
            if not listening:
                network += f",hostfwd=tcp:127.0.0.1:{31000 + int(release)}-:22"
            argv = [
                "qemu-system-x86_64", "-machine", "pc,accel=kvm", "-smbios", "type=1,serial=ds=nocloud",
                "-cpu", "host", "-smp", str(GUEST_CPUS), "-m", "5632", "-display", "none", "-serial", "none",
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
            process = subprocess.Popen(argv)
            yield process, p
        finally:
            if process is not None:
                shutdown(process, p["qmp"])
            prune(p)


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
            if free_space() >= RESERVE and memory_available() >= ADMIT_MEMORY:
                for number in (1, 2):
                    with (CONTROL / f"slot-{number}.lock").open("a") as slot:
                        try:
                            fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            continue
                        client.sendall(b"Y")
                        released(client, ended)
                        return
            ended.wait(2)


def released(client, ended):
    # The job-completed hook sends D: the job is over and the guest only waits to power off, so the
    # slot goes to the next job now rather than when the guest exits a minute later. A
    # job could send D early, but that only lets the third guest start, and only with the memory
    # for it (ADMIT_MEMORY).
    while not ended.is_set():
        try:
            data = client.recv(1)
        except TimeoutError:
            continue
        except OSError:
            data = b""
        if data == b"D":
            return
        if data == b"":
            # The port's socket is gone, which happens only as QEMU exits: hold the slot until then.
            ended.wait()
            return


def serve(release):
    ended = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: ended.set())
    with guest(release, listening=True) as (process, p):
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
                                 "--name", f"krnl-{release}-rog", "--labels", f"krnl-{release}",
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
    parser.add_argument("command", choices=("status", "start", "stop", "register", "prune", "serve", "wait-volume", "refresh"))
    parser.add_argument("release", nargs="?", choices=RELEASES)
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
