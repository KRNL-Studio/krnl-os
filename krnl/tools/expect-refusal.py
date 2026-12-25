#!/usr/bin/env python3
"""Check that a build is refused for the reason we expect, and stop it as soon as it is.

    expect-refusal.py "words of the error" cargo check --release ...

rustc prints a compile_error! in the first seconds, then spends as long again checking the rest of
the crate before it gives up. An error can't be taken back, so the build has failed once the line is
there, and the rest of it proves nothing.

Only a line rustc prints as an error counts, never a warning or a line of source with the same words.
Passes on that line. Fails if the build succeeds, or fails for any other reason.
"""
import os
import re
import signal
import subprocess
import sys

COLOUR = re.compile(r"\x1b\[[0-9;]*m")
ERROR = re.compile(r"error(?:\[E\d+\])?: ")


def refused(line, words):
    line = COLOUR.sub("", line)
    return bool(ERROR.match(line)) and words in line


def stop(build):
    try:
        os.killpg(build.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass  # It has already ended. macOS says so with a permission error.
    build.wait()


def main(words, command):
    # Its own group, so stopping cargo stops the compilers it started too.
    build = subprocess.Popen(command, stderr=subprocess.PIPE, text=True, errors="replace", start_new_session=True)
    log = []
    for line in build.stderr:
        log.append(line)
        if refused(line, words):
            print(f"Refused, as it should be: {COLOUR.sub('', line).strip()}")
            stop(build)
            return 0
    code = build.wait()
    sys.stdout.write("".join(log))
    print("The build succeeded, and it must not." if code == 0 else f"The build failed, but not with: {words}")
    return 1


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("usage: expect-refusal.py WORDS COMMAND...")
    sys.exit(main(sys.argv[1], sys.argv[2:]))
