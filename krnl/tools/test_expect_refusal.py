"""Run from krnl/: python3 -B -m unittest discover -s tools -p test_expect_refusal.py"""
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("expect-refusal.py")
WORDS = "must not be built with test-identities"


def run(body, **options):
    return subprocess.run([sys.executable, "-B", SCRIPT, WORDS, "bash", "-c", body],
                          capture_output=True, text=True, timeout=60, **options)


class ExpectRefusalTests(unittest.TestCase):
    def test_passes_on_the_error_and_stops_the_build_and_what_it_started(self):
        with tempfile.TemporaryDirectory() as directory:
            fifo = Path(directory, "alive")
            os.mkfifo(fifo)
            reader = subprocess.Popen(["cat", fifo], stdout=subprocess.PIPE)
            self.addCleanup(reader.kill)
            # The compiler cargo starts opens the pipe, then prints the error. Reading to the pipe's end
            # returns only once that compiler is gone.
            result = run(f"(exec 3> {fifo}; echo 'error: krnl-api {WORDS}' >&2; exec sleep 1000) & wait")
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            reader.communicate(timeout=30)

    def test_reads_coloured_and_numbered_errors(self):
        for line in (f"\\033[1m\\033[91merror\\033[0m\\033[1m: krnl-api {WORDS}\\033[0m", f"error[E0080]: {WORDS}"):
            with self.subTest(line=line):
                self.assertEqual(run(f"printf '{line}\\n' >&2; exit 101").returncode, 0)

    def test_fails_when_the_build_succeeds(self):
        result = run("echo Finished >&2")
        self.assertEqual(result.returncode, 1)
        self.assertIn("The build succeeded", result.stdout)

    def test_fails_when_the_words_are_not_the_error(self):
        for line in (f"warning: {WORDS}", f"63 | compile_error!(\"{WORDS}\");", "error: linking with `cc` failed"):
            for code in (0, 101):
                with self.subTest(line=line, code=code):
                    result = run(f"cat >&2 <<'END'\n{line}\nEND\nexit {code}")
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(line, result.stdout, "the log says what happened instead")


if __name__ == "__main__":
    unittest.main()
