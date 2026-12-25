"""Run from krnl/: python3 -B -m unittest discover -s tools -p test_side_by_side.py"""
import os
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("side-by-side.py")


class SideBySideTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "temp").mkdir()
        debug = self.root / "target" / "debug"
        debug.mkdir(parents=True)
        (debug / ".cargo-lock").touch()
        (debug / "dependency").write_text("built")
        os.utime(debug / "dependency", (1000, 1000))

    def run_checks(self, *argv):
        env = {**os.environ, "RUNNER_TEMP": str(self.root / "temp")}
        env.pop("CARGO_TARGET_DIR", None)
        return subprocess.run([sys.executable, "-B", SCRIPT, *argv], cwd=self.root, env=env,
                              capture_output=True, text=True, timeout=60)

    def test_checks_run_at_the_same_time(self):
        # Each waits to hear from the other, so one after the other would never end.
        os.mkfifo(self.root / "a")
        os.mkfifo(self.root / "b")
        result = self.run_checks("One", "echo hi > a; read x < b", "Two", "read x < a; echo hi > b")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_second_check_gets_its_own_copy_of_target(self):
        result = self.run_checks(
            "One", 'test -z "${CARGO_TARGET_DIR:-}"; echo one > target/debug/one',
            "Two", 'cd "$CARGO_TARGET_DIR/debug"; test ! -e .cargo-lock; cat dependency; test ! dependency -nt "$OLDPWD/target/debug/dependency"; echo changed > dependency')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        debug = self.root / "target" / "debug"
        self.assertEqual((debug / "dependency").read_text(), "built", "a check never writes to another's target")
        self.assertTrue((debug / "one").exists())
        self.assertEqual(list((self.root / "temp").iterdir()), [], "the copy goes when the checks end")

    def test_one_failure_fails_the_step_and_the_other_still_finishes(self):
        for turn in ([], ["--in-turn"]):
            for failing in (0, 1):
                with self.subTest(turn=turn, failing=failing):
                    commands = ["echo fine", "echo fine"]
                    commands[failing] = "echo broken | cat; false | cat; echo not reached"
                    result = self.run_checks(*turn, "One", commands[0], "Two", commands[1])
                    self.assertEqual(result.returncode, 1)
                    self.assertIn("broken\n", result.stdout)
                    self.assertNotIn("not reached\n", result.stdout)
                    self.assertIn("fine\n", result.stdout)
                    self.assertIn(f"::error::{['One', 'Two'][failing]} failed", result.stdout)

    def test_a_run_that_is_stopped_has_already_shown_what_each_check_printed(self):
        # A hung test never ends, so its output must not wait for that.
        os.mkfifo(self.root / "never")
        for turn in ([], ["--in-turn"]):
            with self.subTest(turn=turn):
                checks = subprocess.Popen(
                    [sys.executable, "-B", SCRIPT, *turn, "One", "echo slow test; read x < never", "Two", "true"],
                    cwd=self.root, env={**os.environ, "RUNNER_TEMP": str(self.root / "temp")},
                    stdout=subprocess.PIPE, text=True, start_new_session=True)
                # Only so that a script that shows nothing fails here instead of hanging.
                giving_up = threading.Timer(30, os.killpg, (checks.pid, signal.SIGKILL))
                giving_up.start()
                shown = any(line == "One | slow test\n" for line in checks.stdout)
                giving_up.cancel()
                if checks.poll() is None:
                    os.killpg(checks.pid, signal.SIGKILL)
                checks.stdout.close()
                checks.wait()
                self.assertTrue(shown)

    def test_in_turn_they_share_target_so_the_cache_gets_everything(self):
        result = self.run_checks("--in-turn", "One", "echo one > target/debug/one",
                                 "Two", 'test -z "${CARGO_TARGET_DIR:-}"; cat target/debug/one')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_works_before_anything_is_built(self):
        subprocess.run(["rm", "-r", self.root / "target"], check=True)
        self.assertEqual(self.run_checks("One", "true", "Two", "true").returncode, 0)


if __name__ == "__main__":
    unittest.main()
