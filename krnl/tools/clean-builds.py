#!/usr/bin/env python3
"""List old Rust build output in this repository's worktrees, and delete it when asked.

    python3 krnl/tools/clean-builds.py                    list what is old
    python3 krnl/tools/clean-builds.py --delete           delete it
    python3 krnl/tools/clean-builds.py --days 5           old means untouched for five days, not two

Each worktree builds into its own krnl/target, up to 26 GB, and nothing removes it when the work is merged.
Only cargo's own output goes: a krnl/target folder that cargo marked as its cache, that no build has written
to for some days and that no cargo is using now. Source, commits and worktrees stay as they are.
"""

import argparse
import fcntl
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

DAY = 24 * 60 * 60
# Cargo writes this file into every target folder it makes (https://bford.info/cachedir/).
MARK = "Signature: 8a477f597d28d172789f06886806bc55"


def worktrees(repository):
    listed = subprocess.run(["git", "worktree", "list", "--porcelain", "-z"], cwd=repository, check=True,
                            capture_output=True, text=True).stdout
    return [Path(line.removeprefix("worktree ")) for line in listed.split("\0") if line.startswith("worktree ")]


def is_cargos(target):
    """A real folder, not a link to one that other worktrees may share, with cargo's own mark in it."""
    try:
        return target.is_dir() and not target.is_symlink() and (target / "CACHEDIR.TAG").read_text().startswith(MARK)
    except OSError:
        return False


def profiles(target):
    """The folders cargo builds in: debug, release and the same under each target triple."""
    return [lock.parent for pattern in ("*/.cargo-lock", "*/*/.cargo-lock") for lock in target.glob(pattern)]


def last_built(target):
    """When a build last added something. Each new artifact changes the time on one of these folders."""
    times = [target.stat().st_mtime]
    for profile in profiles(target):
        for name in (".", "deps", ".fingerprint", "build", "incremental", "examples"):
            try:
                times.append((profile / name).stat().st_mtime)
            except FileNotFoundError:
                pass
    return max(times)


def in_use(target):
    """Cargo holds a lock on the folder it builds in for as long as it builds."""
    for profile in profiles(target):
        with open(profile / ".cargo-lock", "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
    return False


def size(folder):
    total = 0
    for parent, _, names in os.walk(folder):
        for name in names:
            try:
                total += os.lstat(os.path.join(parent, name)).st_blocks * 512
            except FileNotFoundError:
                pass
    return total


def old_targets(repository, days, now):
    for worktree in worktrees(repository):
        target = worktree / "krnl" / "target"
        if is_cargos(target) and now - last_built(target) >= days * DAY and not in_use(target):
            yield target


def main(arguments):
    parser = argparse.ArgumentParser(description="List or delete old Rust build output in this repository's worktrees.")
    parser.add_argument("--days", type=float, default=2, help="how long a folder must be untouched (default 2)")
    parser.add_argument("--delete", action="store_true", help="delete what is listed")
    options = parser.parse_args(arguments)
    if options.days < 0:
        parser.error("--days cannot be negative")
    total = 0
    for target in old_targets(Path(__file__).resolve().parent, options.days, time.time()):
        held = size(target)
        total += held
        if options.delete:
            shutil.rmtree(target)
        print(f"{held / 1e9:6.1f} GB  {target}")
    if options.delete:
        print(f"{total / 1e9:.1f} GB deleted")
    else:
        print(f"{total / 1e9:.1f} GB is old build output" + ("; add --delete to delete it" if total else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
