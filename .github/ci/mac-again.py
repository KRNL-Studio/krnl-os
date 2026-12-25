#!/usr/bin/env python3
"""Start a run of the Mac check (krnl-mac.yml) again if GitHub had no Mac for it.

usage: mac-again.py RUN

GitHub ends a job after 15 minutes when it has no Mac to give, before the first step. Nothing was tested then,
but the commit looks broken. A test that failed is a result and is never run again.
"""

import json
import os
import subprocess
import sys
import time

WORKFLOW = "krnl-mac.yml"
# How GitHub says it in the job's annotations. A job that somebody cancelled in the queue has no such note.
NO_MAC = "not acquired by Runner"
# In the 36 jobs of 24 and 25 December 2026, GitHub had no Mac three times in a row at most.
TRIES = 5


def github(path, method="GET"):
    answer = subprocess.run(["gh", "api", "--method", method, f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"],
                            check=True, stdout=subprocess.PIPE, text=True).stdout
    return json.loads(answer) if answer.strip() else None


def ended(number, api, pause):
    """The run, once it has ended: only then can it start again."""
    for _ in range(60):
        run = api(f"actions/runs/{number}")
        if run["status"] == "completed":
            return run
        pause(5)
    raise SystemExit(f"run {number} had not ended after five minutes")


def had_no_mac(run, api):
    jobs = api(f"actions/runs/{run['id']}/jobs")["jobs"]
    return any(NO_MAC in note["message"]
               for job in jobs if job["conclusion"] in ("cancelled", "failure") and not job["runner_id"]
               for note in api(f"check-runs/{job['id']}/annotations"))


def main(number, api=github, pause=time.sleep):
    if not (number.isascii() and number.isdigit()):
        raise SystemExit("usage: mac-again.py RUN")
    run = ended(number, api, pause)
    if run["path"] != f".github/workflows/{WORKFLOW}":
        raise SystemExit(f"run {number} is not a Mac check")
    if not had_no_mac(run, api):
        return "GitHub had a Mac, so the result stands."
    # A newer run tests this code too. Starting this one again could push it out of the queue.
    newest = api(f"actions/workflows/{WORKFLOW}/runs?branch={run['head_branch']}&event={run['event']}&per_page=1")
    if newest["workflow_runs"][0]["id"] != run["id"]:
        return "GitHub had no Mac. A newer run covers this commit."
    if run["run_attempt"] >= TRIES:
        return (f"::warning::GitHub had no Mac in {TRIES} tries. Nothing is wrong with the commit, but no Mac has "
                "tested it. Start the Mac check by hand later, or run it on your own Mac (docs/release-runbook.md).")
    api(f"actions/runs/{number}/rerun-failed-jobs", "POST")
    return f"GitHub had no Mac. Started try {run['run_attempt'] + 1} of {TRIES}."


if __name__ == "__main__":
    print(main(*sys.argv[1:2] or [""]))
