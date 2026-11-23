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


FIXTURES = {
    ROUTE: {"action": "secretLocations", "markers": ["sentinel-proof"]},
    "/api/test/h4-release-fixture": {"action": "loseCaptureReply"},
}


def route_status(core, route, *, launch=True, imitate=False):
    headers = {"Content-Type": "application/json"}
    if launch:
        headers["Authorization"] = f"Bearer {core._token}"
    if imitate:
        headers["X-Krnl-Person"] = "fixture"
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=core._timeout)
    try:
        connection.request("POST", route, json.dumps(FIXTURES[route]), headers)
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
    routes = tuple(route.encode() for route in FIXTURES)
    markers = (*routes, b"--h4-memory-github", b"h4_decrypted_markers", b"h4_release_fixture")
    with args.default.open("rb") as binary, mmap.mmap(binary.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
        for marker in markers:
            require(mapped.find(marker) < 0, f"default binary contains fixture marker {marker!r}")
    print("default: fixture routes and markers absent")
    # Release optimization can inline a flag comparison and strip private symbols.
    # The feature binary's HTTP checks below exercise its routes independently.
    with args.feature.open("rb") as binary, mmap.mmap(binary.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
        for route in routes:
            require(mapped.find(route) >= 0, f"feature binary is missing route {route!r}")
    print("feature: fixture routes present")

    with LIFECYCLE["Harness"](args.default, timeout=20, keep=True) as harness:
        for route in FIXTURES:
            require(route_status(harness.a, route) == 404, f"default executable exposed {route}")
    with H1["Harness"](args.feature, timeout=20, keep=True) as harness:
        for route in FIXTURES:
            require(route_status(harness.a, route, launch=False) == 401, f"{route} accepted no launch token")
            require(route_status(harness.a, route, imitate=True) == 401, f"{route} accepted impersonation")
            require(route_status(harness.a, route) == 200, f"feature executable did not serve {route}")
            print(f"{route}: default 404; feature launch token 200, missing token 401, impersonation 401.")


if __name__ == "__main__":
    main()
