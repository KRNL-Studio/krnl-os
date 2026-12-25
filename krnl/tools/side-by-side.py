#!/usr/bin/env python3
"""Run two Cargo checks at once instead of one after the other, for CI.

    side-by-side.py [--in-turn] "Test" "cargo test ..." "Clippy" "cargo clippy ..."

Two Cargo commands can't share a target folder: the second waits for the first. So every check after
the first gets a copy of target/ as the cache restored it, outside the workspace, through
CARGO_TARGET_DIR. Each line is printed as it comes, after its check's name, so a run that is stopped
still shows how far each check got. All of them run to the end even if one fails.

What a copy builds is thrown away. Use --in-turn when the dependencies are not all in target/ yet:
building them twice at once saves nothing, and a job that saves target/ as the cache needs all of it.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def copy_target(target, copy):
    # Real copies, not hard links: Cargo writes some of its files in place.
    if target.exists():
        subprocess.run(["cp", "-a", target, copy], check=True)
        # The lock is on the file itself, so a copy needs its own.
        for lock in copy.glob("*/.cargo-lock"):
            lock.unlink()


def run(name, command, env):
    started = time.monotonic()
    check = subprocess.Popen(["bash", "-eo", "pipefail", "-c", command], env=env, text=True, errors="replace",
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    with check.stdout:
        for line in check.stdout:
            say(f"{name} | {line.rstrip()}")
    passed = check.wait() == 0
    result = "passed" if passed else f"failed with exit code {check.returncode}"
    say(f"{name} {result} in {time.monotonic() - started:.0f}s")
    if not passed:
        say(f"::error::{name} {result}")
    return passed


def say(line):
    # One write for each line, so that two checks can't share one.
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def main(argv):
    in_turn = argv[:1] == ["--in-turn"]
    argv = argv[in_turn:]
    if not argv or len(argv) % 2:
        sys.exit("usage: side-by-side.py [--in-turn] NAME COMMAND [NAME COMMAND]...")
    checks = list(zip(argv[::2], argv[1::2]))
    if in_turn:
        return 0 if all([run(name, command, os.environ) for name, command in checks]) else 1
    copies = Path(tempfile.mkdtemp(prefix="side-by-side.", dir=os.environ.get("RUNNER_TEMP")))
    try:
        envs = [os.environ]
        for number in range(1, len(checks)):
            copy_target(Path("target"), copies / str(number))
            envs.append({**os.environ, "CARGO_TARGET_DIR": str(copies / str(number))})
        with ThreadPoolExecutor(len(checks)) as pool:
            passed = list(pool.map(run, *zip(*checks), envs))
        return 0 if all(passed) else 1
    finally:
        shutil.rmtree(copies, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
