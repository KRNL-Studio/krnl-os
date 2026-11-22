#!/usr/bin/env python3
"""Measure fixture UDP reachability without opening any product or control port."""

import argparse
from ipaddress import ip_address
import json
from pathlib import Path
import shlex
import socket
import subprocess


ROG_ROOT = Path("/mnt/rog-data/Media/krnl-build/m-g5")
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "rog-workstation"]
REMOTE = """
import json, socket, sys
source, target, remote_port, family = sys.argv[1:]
with socket.socket(socket.AF_INET if family == "4" else socket.AF_INET6, socket.SOCK_DGRAM) as sock:
    sock.bind((source, 0))
    sock.settimeout(6)
    print(sock.getsockname()[1], flush=True)
    sock.sendto(b"g5-rog-datagram", (target, int(remote_port)))
    try:
        packet, sender = sock.recvfrom(64)
        received = packet == b"g5-mac-datagram" and sender[:2] == (target, int(remote_port))
    except socket.timeout:
        received = False
    print(json.dumps({"mac_to_rog": received}), flush=True)
"""


def probe(mac, rog):
    boundary = ip_address(mac)
    if boundary.version != ip_address(rog).version:
        raise ValueError("both fixture addresses must use the same family")
    stack = socket.AF_INET if boundary.version == 4 else socket.AF_INET6
    with socket.socket(stack, socket.SOCK_DGRAM) as sock:
        sock.bind((mac, 0))
        sock.settimeout(7)
        command = "cd " + shlex.quote(str(ROG_ROOT)) + " && exec " + shlex.join(
            ["python3", "-c", REMOTE, rog, mac, str(sock.getsockname()[1]), str(boundary.version)])
        with subprocess.Popen([*SSH, command], stdout=subprocess.PIPE, text=True) as process:
            line = process.stdout.readline()
            port = int(line)
            sock.sendto(b"g5-mac-datagram", (rog, port))
            try:
                packet, sender = sock.recvfrom(64)
                received = packet == b"g5-rog-datagram" and sender[:2] == (rog, port)
            except socket.timeout:
                received = False
            stdout, _ = process.communicate(timeout=12)
            if process.returncode:
                raise RuntimeError(f"remote fixture exited with {process.returncode}")
            return {"mac": mac, "rog": rog, "rog_port": port, "mac_port": sock.getsockname()[1],
                    "rog_to_mac": received, **json.loads(stdout)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mac")
    parser.add_argument("rog")
    args = parser.parse_args()
    subprocess.run([*SSH, f"mkdir -p {shlex.quote(str(ROG_ROOT))}"], check=True, timeout=15)
    print(json.dumps(probe(args.mac, args.rog)))


if __name__ == "__main__":
    main()
