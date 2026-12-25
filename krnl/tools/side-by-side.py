#!/usr/bin/env python3
"""Run two Cargo checks at once instead of one after the other, for CI.

    side-by-side.py [--in-turn] "Test" "cargo test ..." "Clippy" "cargo clippy ..."

Two Cargo commands can't share a target folder: the second waits for the first. So every check after
the first gets a copy of target/ as the cache restored it, outside the workspace, through
CARGO_TARGET_DIR. Each check's output is printed whole when it ends, and all of them run to the end
even if one fails.

What a copy builds is thrown away. Use --in-turn when the job is about to save target/ as the cache,
so that everything the checks built is in it.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path


def copy_target(target, copy):
    # Real copies, not hard links: Cargo writes some of its files in place.
    if target.exists():
        subprocess.run(["cp", "-a", target, copy], check=True)
        # The lock is on the file itself, so a copy needs its own.
        for lock in copy.glob("*/.cargo-lock"):
            lock.unlink()


def run(command, env):
    started = time.monotonic()
    done = subprocess.run(["bash", "-eo", "pipefail", "-c", command], env=env, text=True, errors="replace",
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return done, time.monotonic() - started


def report(name, done, seconds):
    result = "passed" if done.returncode == 0 else f"failed with exit code {done.returncode}"
    print(f"::group::{name}: {result} in {seconds:.0f}s")
    print(done.stdout, end="" if done.stdout.endswith("\n") else "\n")
    print("::endgroup::", flush=True)
    if done.returncode != 0:
        print(f"::error::{name} {result}", flush=True)
    return done.returncode == 0


def main(argv):
    in_turn = argv[:1] == ["--in-turn"]
    argv = argv[in_turn:]
    if not argv or len(argv) % 2:
        sys.exit("usage: side-by-side.py [--in-turn] NAME COMMAND [NAME COMMAND]...")
    checks = list(zip(argv[::2], argv[1::2]))
    if in_turn:
        return 0 if all([report(name, *run(command, os.environ)) for name, command in checks]) else 1
    copies = Path(tempfile.mkdtemp(prefix="side-by-side.", dir=os.environ.get("RUNNER_TEMP")))
    try:
        envs = [os.environ]
        for number in range(1, len(checks)):
            copy_target(Path("target"), copies / str(number))
            envs.append({**os.environ, "CARGO_TARGET_DIR": str(copies / str(number))})
        passed = True
        with ThreadPoolExecutor(len(checks)) as pool:
            running = {pool.submit(run, command, env): name for (name, command), env in zip(checks, envs)}
            for check in as_completed(running):
                passed &= report(running[check], *check.result())
        return 0 if passed else 1
    finally:
        shutil.rmtree(copies, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
