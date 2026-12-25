"""Print a hash of what decides the crates that krnl/Dockerfile.cloud compiles from crates.io.

The cloud image check (.github/workflows/krnl-cloud-image.yml) keeps those crates under it. A hash of the
whole Cargo.lock would change with every release and with crates only the desktop app uses, and each new
one costs about 260 MB of a cache that is already full.
"""
import hashlib
import json
import sys
import tomllib
from pathlib import Path


def outside_crates(lock):
    """The locked packages that krnl-cloud reaches and that come from outside this repository."""
    named = {}
    for package in lock["package"]:
        named.setdefault(package["name"], []).append(package)
    reached, todo = {}, ["krnl-cloud"]
    while todo:
        name, *version = todo.pop().split(" ")  # "name", or "name version" when two versions are locked
        for package in named[name]:
            key = (name, package["version"])
            if key not in reached and version[:1] in ([], [package["version"]]):
                reached[key] = package
                todo += package.get("dependencies", [])
    return [reached[key] for key in sorted(reached) if "source" in reached[key]]


def key(lock, manifest):
    shared = {name: spec for name, spec in manifest["workspace"]["dependencies"].items()
              if not (isinstance(spec, dict) and "path" in spec)}
    parts = [outside_crates(lock), shared, manifest.get("patch"), manifest["profile"]["release"]]
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


if __name__ == "__main__":
    krnl = Path(sys.argv[1])
    print(key(*(tomllib.loads((krnl / name).read_text()) for name in ("Cargo.lock", "Cargo.toml"))))
