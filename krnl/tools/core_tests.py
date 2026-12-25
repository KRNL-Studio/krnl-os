#!/usr/bin/env python3
"""Run the core's Rust tests in parts, for Core CI. Run it from krnl/.

  python3 tools/core_tests.py api 1/2    half of krnl-api's own unit tests, in one program
  python3 tools/core_tests.py rest       everything else, a few test programs at a time

krnl-api's unit tests are one crate that takes about two minutes to compile, and Cargo runs test programs one after
another. Together the parts run each test that `cargo test --workspace` runs, once. The parked crates and the desktop
app have jobs of their own.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import subprocess
import sys
import threading
import time

WORKSPACE = ["--workspace", "--exclude", "krnl-desktop", "--exclude", "krnl-sync", "--exclude", "krnl-identity"]
API = ["-p", "krnl-api", "--lib"]
# What `rest` builds: every crate but krnl-api whole, then the programs, which adds krnl-api's. Naming the whole
# workspace both times keeps the dependencies' features the same: `-p krnl-api` here would build them again.
REST = [[*WORKSPACE, "--exclude", "krnl-api"], [*WORKSPACE, "--bins", "--test", "*"]]
# The slowest programs start first, so none is left running alone at the end. The order changes nothing else.
SLOW = ["krnl-cloud lib", "krnld launch", "krnl-store lib", "krnl-import lib"]
AT_ONCE = 3
RESULT = re.compile(r"^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored; ", re.M)


def programs(messages):
    """The test programs in Cargo's JSON messages, as {path: (name, folder)}."""
    found = {}
    for line in messages.splitlines():
        if not line.startswith("{"):
            continue
        message = json.loads(line)
        if message.get("reason") == "compiler-artifact" and message["profile"]["test"] and message["executable"]:
            folder = os.path.dirname(message["manifest_path"])
            target = message["target"]
            kind = "lib" if "lib" in target["kind"] else target["name"]
            if "bin" in target["kind"]:
                kind += " (program)"
            found[message["executable"]] = (f"{os.path.basename(folder)} {kind}", folder)
    return found


def build(args):
    built = subprocess.run(["cargo", "test", "--locked", "--no-run", "--message-format=json-render-diagnostics", *args],
                           stdout=subprocess.PIPE, text=True)
    if built.returncode:
        sys.exit(built.returncode)
    return programs(built.stdout)


def part(names, spec):
    """Every n-th name, so that a slow module's tests are shared out."""
    match = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", spec)
    if not match or int(match[1]) > int(match[2]):
        sys.exit(f"core tests: {spec} is not a part, such as 1/2")
    return sorted(names)[int(match[1]) - 1::int(match[2])]


def slowest_first(found):
    order = {name: i for i, name in enumerate(SLOW)}
    return sorted(found.items(), key=lambda item: order.get(item[1][0], len(order)))


def counts(output):
    """(passed, failed, ignored) of a program. A test that starts the program again prints a result of its own first."""
    results = RESULT.findall(output)
    return tuple(map(int, results[-1])) if results else None


def run_all(jobs, at_once):
    """Run (name, command, folder, env) jobs, print each one's output whole, and return the exit code."""
    lock, failed, total = threading.Lock(), [], [0, 0, 0]

    def run(job):
        name, command, folder, env = job
        started = time.monotonic()
        done = subprocess.run(command, cwd=folder, env={**os.environ, **env},
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        output = done.stdout.decode(errors="replace")
        # Rustdoc prints one result for each crate, and a program prints its own last.
        found = [counts(output)] if name != "doc tests" else [tuple(map(int, r)) for r in RESULT.findall(output)]
        with lock:
            print(f"\n=== {name} ({time.monotonic() - started:.1f}s)\n{output}", end="", flush=True)
            if done.returncode or not found or None in found:
                failed.append(name)
            for result in filter(None, found):
                for i, n in enumerate(result):
                    total[i] += n

    with ThreadPoolExecutor(at_once) as pool:
        list(pool.map(run, jobs))
    print(f"\ncore tests: {total[0]} passed, {total[1]} failed, {total[2]} ignored, in {len(jobs)} programs")
    if failed:
        print("core tests: failed:", *sorted(failed), sep="\n  ")
    return 1 if failed else 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=["api", "rest"])
    parser.add_argument("part", nargs="?", default="1/1")
    args = parser.parse_args()
    if args.suite == "api":
        found = build(API)
        if len(found) != 1:
            sys.exit(f"core tests: expected krnl-api's one unit test program, found {len(found)}")
        [(path, (name, folder))] = found.items()
        listed = subprocess.run([path, "--list", "--format", "terse"], cwd=folder, check=True,
                                stdout=subprocess.PIPE, text=True).stdout
        names = [line[: -len(": test")] for line in listed.splitlines() if line.endswith(": test")]
        mine = part(names, args.part)
        if not mine:
            sys.exit("core tests: krnl-api listed no tests")
        print(f"core tests: {len(mine)} of krnl-api's {len(names)} unit tests, part {args.part}", flush=True)
        # Straight to the log: with one program there is nothing to keep apart.
        return subprocess.call([path, "--exact", *mine], cwd=folder, env={**os.environ, "CARGO_MANIFEST_DIR": folder})
    found = {}
    for selection in REST:
        found.update(build(selection))
    jobs = [(name, [path], folder, {"CARGO_MANIFEST_DIR": folder}) for path, (name, folder) in slowest_first(found)]
    # Cargo sets the folder itself. With it set here, ring's build script runs again and most of the core rebuilds.
    jobs.append(("doc tests", ["cargo", "test", "--locked", "--doc", *WORKSPACE], os.getcwd(), {}))
    return run_all(jobs, AT_ONCE)


if __name__ == "__main__":
    sys.exit(main())
