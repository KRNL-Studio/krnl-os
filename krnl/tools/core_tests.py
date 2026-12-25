#!/usr/bin/env python3
"""Run the core's Rust tests in parts, for Core CI. Run it from krnl/.

  python3 tools/core_tests.py api 1/2    half of krnl-api's own unit tests, in one program
  python3 tools/core_tests.py rest       everything else, a few test programs at a time, from as soon as they are built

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
# These crates' tests need nothing but the processor and a folder, so they start while Cargo compiles krnl-cloud. They
# run niced: they take only the time the compiler leaves. The others, krnld's above all, wait on real programs and
# sockets, and start when the compiler has finished.
EARLY = ["krnl-core", "krnl-docs", "krnl-import", "krnl-pictures", "krnl-store"]
# The slowest programs start first, so none is left running alone at the end. The order changes nothing else.
SLOW = ["krnl-cloud lib", "krnld launch", "krnl-store lib", "krnl-import lib"]
AT_ONCE = 3
DOC = "doc tests"
RESULT = re.compile(r"^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored; ", re.M)
SLOW_TEST = b" has been running for over "


def program(line):
    """The test program a line of Cargo's JSON messages reports, as (path, name, folder), or None."""
    if not line.startswith("{"):
        return None
    message = json.loads(line)
    if message.get("reason") != "compiler-artifact" or not message["profile"]["test"] or not message["executable"]:
        return None
    folder, target = os.path.dirname(message["manifest_path"]), message["target"]
    kind = "lib" if "lib" in target["kind"] else target["name"]
    if "bin" in target["kind"]:
        kind += " (program)"
    return message["executable"], f"{os.path.basename(folder)} {kind}", folder


def build(args):
    """Build these tests, and yield each test program as Cargo finishes it."""
    command = ["cargo", "test", "--locked", "--no-run", "--message-format=json-render-diagnostics", *args]
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as cargo:
        yield from filter(None, map(program, cargo.stdout))
    if cargo.returncode:
        raise subprocess.CalledProcessError(cargo.returncode, command)


def part(names, spec):
    """Every n-th name, so that a slow module's tests are shared out."""
    match = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", spec)
    if not match or int(match[1]) > int(match[2]):
        sys.exit(f"core tests: {spec} is not a part, such as 1/2")
    return sorted(names)[int(match[1]) - 1::int(match[2])]


def slowest_first(found):
    order = {name: i for i, name in enumerate(SLOW)}
    return sorted(found, key=lambda item: order.get(item[1], len(order)))


def counts(output):
    """(passed, failed, ignored) of a program. A test that starts the program again prints a result of its own first."""
    results = RESULT.findall(output)
    return tuple(map(int, results[-1])) if results else None


class Runner:
    """Runs commands a few at a time, and prints each one's output whole when it ends.

    A job that is stopped at its time limit never gets that far. So each program's start, and libtest's line about a
    test that has run for a minute, go to the log as they happen, and name what hung.
    """

    def __init__(self, at_once):
        self.pool, self.lock = ThreadPoolExecutor(at_once), threading.Lock()
        self.runs, self.failed, self.total = [], [], [0, 0, 0]

    def start(self, name, command, folder, env):
        self.runs.append(self.pool.submit(self.run, name, command, folder, env))

    def say(self, line):
        with self.lock:
            print(line, flush=True)

    def run(self, name, command, folder, env):
        started = time.monotonic()
        self.say(f"core tests: started {name}")
        lines = []
        with subprocess.Popen(command, cwd=folder, env={**os.environ, **env}, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as done:
            for line in done.stdout:
                lines.append(line)
                if SLOW_TEST in line:
                    self.say(f"{name}: {line.decode(errors='replace').rstrip()}")
        output = b"".join(lines).decode(errors="replace")
        # Rustdoc prints one result for each crate, and a program prints its own last.
        found = [counts(output)] if name != DOC else [tuple(map(int, r)) for r in RESULT.findall(output)]
        with self.lock:
            print(f"\n=== {name} ({time.monotonic() - started:.1f}s)\n{output}", end="", flush=True)
            if done.returncode or not found or None in found:
                self.failed.append(name)
            for result in filter(None, found):
                self.total = [a + b for a, b in zip(self.total, result)]

    def finish(self):
        """Wait for them all, and return the exit code."""
        for run in self.runs:
            run.result()
        self.pool.shutdown()
        passed, failed, ignored = self.total
        print(f"\ncore tests: {passed} passed, {failed} failed, {ignored} ignored, in {len(self.runs)} programs")
        if self.failed:
            print("core tests: failed:", *sorted(self.failed), sep="\n  ")
        return 1 if self.failed else 0


def rest(runner):
    """Build and run everything but krnl-api's unit tests, each program once."""
    started = set()

    def start(path, name, folder, command=()):
        if path not in started:
            started.add(path)
            runner.start(name, [*command, path], folder, {"CARGO_MANIFEST_DIR": folder})

    def stop(why, code):
        # Let what is running end, and start nothing more.
        runner.pool.shutdown(cancel_futures=True)
        print(f"core tests: {why}, so tests were left out ({code})")
        return code

    try:
        for selection in REST:
            waiting, programs = [], 0
            for found in build(selection):
                programs += 1
                if found[1].split()[0] in EARLY:
                    start(*found, command=["nice", "-n", "19"])
                else:
                    waiting.append(found)
            if not programs:
                return stop(f"Cargo reported no test programs for {' '.join(selection)}", 1)
            for found in slowest_first(waiting):
                start(*found)
    except subprocess.CalledProcessError as error:
        # Cargo has said why.
        return stop("the build failed", error.returncode)
    # Cargo sets CARGO_MANIFEST_DIR itself here. With it set already, ring's build script would run again and most of
    # the core would build again.
    runner.start(DOC, ["cargo", "test", "--locked", "--doc", *WORKSPACE], os.getcwd(), {})
    return runner.finish()


def api(spec):
    [(path, _, folder)] = build(API)
    listed = subprocess.run([path, "--list", "--format", "terse"], cwd=folder, check=True,
                            stdout=subprocess.PIPE, text=True).stdout
    names = [line[: -len(": test")] for line in listed.splitlines() if line.endswith(": test")]
    mine = part(names, spec)
    if not mine:
        sys.exit("core tests: krnl-api listed no tests")
    print(f"core tests: {len(mine)} of krnl-api's {len(names)} unit tests, part {spec}", flush=True)
    # Straight to the log: with one program there is nothing to keep apart.
    return subprocess.call([path, "--exact", *mine], cwd=folder, env={**os.environ, "CARGO_MANIFEST_DIR": folder})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=["api", "rest"])
    parser.add_argument("part", nargs="?", default="1/1")
    args = parser.parse_args()
    return api(args.part) if args.suite == "api" else rest(Runner(AT_ONCE))


if __name__ == "__main__":
    sys.exit(main())
