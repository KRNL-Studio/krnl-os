import os
import subprocess
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("at-once.sh")


class AtOnceTests(unittest.TestCase):
    def run_script(self, *commands, cwd=None):
        # The limit only ends a deadlock. Nothing here waits on a clock.
        return subprocess.run(["bash", str(SCRIPT), *commands], cwd=cwd, capture_output=True, text=True, timeout=60)

    def test_commands_run_at_the_same_time(self):
        with tempfile.TemporaryDirectory() as directory:
            for name in ("one", "two"):
                os.mkfifo(Path(directory) / name)
            # Each waits for the other, so one after the other they would never finish.
            result = self.run_script("echo a > one; cat two", "cat one; echo b > two", cwd=directory)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_output_is_kept_apart_and_in_order(self):
        result = self.run_script("echo first; echo problem >&2", "echo second")
        self.assertEqual(result.returncode, 0)
        lines = [line for line in result.stdout.splitlines() if not line.startswith("::group::")]
        self.assertEqual(lines, ["first", "problem", "::endgroup::", "second", "::endgroup::"])

    def test_any_failure_fails_and_the_rest_still_run(self):
        for commands in (("exit 3", "echo rest"), ("echo rest", "exit 3"), ("echo rest", "false | true; exit 3")):
            with self.subTest(commands=commands):
                result = self.run_script(*commands)
                self.assertEqual(result.returncode, 1)
                self.assertIn("rest", result.stdout.splitlines())
                errors = [line for line in result.stdout.splitlines() if line.startswith("::error::")]
                self.assertEqual(len(errors), 1)
                self.assertIn("exit 3 failed with exit code 3", errors[0])

    def test_every_failure_is_named(self):
        result = self.run_script("exit 1", "exit 2")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.count("::error::"), 2)

    def test_a_killed_command_fails(self):
        self.assertEqual(self.run_script("kill -9 $$").returncode, 1)

    def test_no_commands_is_an_error(self):
        self.assertEqual(self.run_script().returncode, 2)


if __name__ == "__main__":
    unittest.main()
