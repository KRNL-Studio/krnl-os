#!/usr/bin/env python3
"""Prove the hosted H4 route and fixture GitHub switch are exclusive to test identities."""

import argparse
import http.client
import json
import mmap
from pathlib import Path
import tempfile

from hosted import ROUTE
from support import H1, LIFECYCLE, require


def route_status(core, *, launch=True, imitate=False):
    headers = {"Content-Type": "application/json"}
    if launch:
        headers["Authorization"] = f"Bearer {core._token}"
    if imitate:
        headers["X-Krnl-Person"] = "fixture"
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        connection.request("POST", ROUTE, json.dumps({"action": "secretLocations", "markers": ["sentinel-proof"]}), headers)
        with connection.getresponse() as response:
            response.read()
            return response.status
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("default", type=Path)
    parser.add_argument("feature", type=Path)
    parser.add_argument("scratch", type=Path)
    args = parser.parse_args()
    args.scratch.mkdir(parents=True)
    tempfile.tempdir = str(args.scratch)
    for name, path, feature in (("default", args.default, False), ("feature", args.feature, True)):
        with path.open("rb") as binary, mmap.mmap(binary.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
            for marker in (ROUTE.encode(), b"--h4-memory-github", b"h4_decrypted_markers"):
                require((mapped.find(marker) >= 0) == feature, f"{name} binary has incorrect fixture marker {marker!r}")
        print(f"{name}: fixture markers {'present' if feature else 'absent'}")

    with LIFECYCLE["Harness"](args.default, timeout=20, keep=True) as harness:
        require(route_status(harness.a) == 404, "default executable exposed the H4 handler")
    with H1["Harness"](args.feature, timeout=20, keep=True) as harness:
        require(route_status(harness.a) == 200, "feature executable did not serve the authenticated H4 handler")
        require(route_status(harness.a, launch=False) == 401, "H4 accepted a request without the launch token")
        require(route_status(harness.a, imitate=True) == 401, "H4 accepted impersonation")
    print("Default HTTP 404; feature launch token 200, missing token 401, impersonation 401.")


if __name__ == "__main__":
    main()
