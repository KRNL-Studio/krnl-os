import runpy
import unittest
from pathlib import Path

script = runpy.run_path(str(Path(__file__).with_name("mac-again.py")))
main, TRIES = script["main"], script["TRIES"]
NO_MAC = "The job was not acquired by Runner of type hosted even after multiple attempts"


class GitHub:
    """Stands in for GitHub's API, with one run of the Mac check."""

    def __init__(self, *, conclusion="cancelled", runner=0, notes=(NO_MAC,), attempt=1, newest=7, waits=0, path="krnl-mac.yml"):
        self.run = {"id": 7, "path": f".github/workflows/{path}", "event": "push", "head_branch": "main", "run_attempt": attempt}
        self.job = {"id": 70, "conclusion": conclusion, "runner_id": runner}
        self.notes, self.newest, self.waits = notes, newest, waits
        self.started = []

    def __call__(self, path, method="GET"):
        if method == "POST":
            self.started.append(path)
            return None
        if path == "actions/runs/7":
            self.waits -= 1
            return {**self.run, "status": "completed" if self.waits < 0 else "in_progress"}
        return {
            "actions/runs/7/jobs": {"jobs": [self.job, {"id": 71, "conclusion": "success", "runner_id": 5}]},
            "check-runs/70/annotations": [{"message": note} for note in self.notes],
            "actions/workflows/krnl-mac.yml/runs?branch=main&event=push&per_page=1": {"workflow_runs": [{"id": self.newest}]},
        }[path]


class MacAgainTests(unittest.TestCase):
    def decide(self, **run):
        github, pauses = GitHub(**run), []
        said = main("7", github, pauses.append)
        return github.started, said, pauses

    def test_starts_again_when_no_mac_came(self):
        started, said, pauses = self.decide()
        self.assertEqual(started, ["actions/runs/7/rerun-failed-jobs"])
        self.assertIn(f"try 2 of {TRIES}", said)
        self.assertEqual(pauses, [])

    def test_waits_for_the_run_to_end_first(self):
        started, _, pauses = self.decide(waits=3)
        self.assertEqual((len(started), len(pauses)), (1, 3))
        with self.assertRaisesRegex(SystemExit, "had not ended"):
            self.decide(waits=1000)

    def test_never_runs_a_result_again(self):
        for run in ({"conclusion": "failure", "runner": 5, "notes": ("Process completed with exit code 1.",)},
                    # Somebody cancelled it, on a Mac or still in the queue.
                    {"runner": 5, "notes": ("The operation was canceled.",)},
                    {"notes": ()}):
            with self.subTest(run=run):
                self.assertEqual(self.decide(**run)[0], [])

    def test_leaves_the_commit_to_a_newer_run(self):
        started, said, _ = self.decide(newest=8)
        self.assertEqual(started, [])
        self.assertIn("newer run", said)

    def test_stops_after_its_last_try_and_says_what_to_do(self):
        self.assertEqual(len(self.decide(attempt=TRIES - 1)[0]), 1)
        started, said, _ = self.decide(attempt=TRIES)
        self.assertEqual(started, [])
        self.assertTrue(said.startswith("::warning::"))
        self.assertIn("docs/release-runbook.md", said)

    def test_refuses_anything_but_a_run_of_the_mac_check(self):
        with self.assertRaisesRegex(SystemExit, "not a Mac check"):
            self.decide(path="krnl-release.yml")
        for number in ("", "7/cancel", "../7", "x"):
            github = GitHub()
            with self.subTest(number=number), self.assertRaisesRegex(SystemExit, "usage"):
                main(number, github)
            self.assertEqual(github.started, [])


if __name__ == "__main__":
    unittest.main()
