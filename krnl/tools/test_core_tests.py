import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

import core_tests


def artifact(crate, kind, name, executable, test=True):
    return json.dumps({"reason": "compiler-artifact", "manifest_path": f"/krnl/crates/{crate}/Cargo.toml",
                       "target": {"kind": [kind], "name": name}, "profile": {"test": test}, "executable": executable})


def result(passed, failed=0, ignored=0, filtered=0):
    word = "FAILED" if failed else "ok"
    return (f"test result: {word}. {passed} passed; {failed} failed; {ignored} ignored; 0 measured; "
            f"{filtered} filtered out; finished in 0.10s")


class CoreTestsTests(unittest.TestCase):
    def run_all(self, *jobs):
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(out):
            runner = core_tests.Runner(2)
            for name, program in jobs:
                runner.start(name, [sys.executable, "-c", program], folder, {"FOLDER": folder})
            return runner.finish(), out.getvalue()

    def rest(self, *builds):
        """What `rest` starts, in order, when Cargo's builds print these lines and end with these codes."""
        started, out = [], io.StringIO()
        runner = core_tests.Runner(1)
        runner.run = lambda name, command, *_: started.append(name + (" (niced)" if command[0] == "nice" else ""))

        def popen(command, **_):
            lines, code = builds[popen.calls]
            popen.calls += 1
            cargo = mock.MagicMock(stdout=iter(lines), returncode=code)
            cargo.__enter__.return_value = cargo
            return cargo

        popen.calls = 0
        with mock.patch.object(core_tests.subprocess, "Popen", popen), contextlib.redirect_stdout(out):
            code = core_tests.rest(runner)
        return code, started, out.getvalue()

    def test_the_parts_hold_every_test_once(self):
        names = [f"module::test_{i}" for i in range(11)]
        for of in (1, 2, 3):
            parts = [core_tests.part(names, f"{i}/{of}") for i in range(1, of + 1)]
            self.assertEqual(sorted(sum(parts, [])), sorted(names))
            self.assertLessEqual(max(map(len, parts)) - min(map(len, parts)), 1)
        for wrong in ("0/2", "3/2", "1", "a/b", ""):
            with self.subTest(part=wrong), self.assertRaises(SystemExit):
                core_tests.part(names, wrong)

    def test_only_test_programs_run_each_with_its_crate_s_folder(self):
        found = [core_tests.program(line) for line in [
            "not JSON",
            json.dumps({"reason": "build-finished", "success": True}),
            artifact("krnl-api", "lib", "krnl_api", None),
            artifact("krnl-api", "bin", "krnl-serve", "/t/krnl-serve", test=False),
            artifact("krnl-api", "bin", "krnl-serve", "/t/deps/krnl_serve-1"),
            artifact("krnl-api", "test", "chat", "/t/deps/chat-1"),
            artifact("krnl-cloud", "lib", "krnl_cloud", "/t/deps/krnl_cloud-1"),
        ]]
        self.assertEqual(found, [
            None, None, None, None,
            ("/t/deps/krnl_serve-1", "krnl-api krnl-serve (program)", "/krnl/crates/krnl-api"),
            ("/t/deps/chat-1", "krnl-api chat", "/krnl/crates/krnl-api"),
            ("/t/deps/krnl_cloud-1", "krnl-cloud lib", "/krnl/crates/krnl-cloud"),
        ])

    def test_each_program_starts_once_and_the_slow_and_early_ones_first(self):
        store = artifact("krnl-store", "lib", "krnl_store", "/t/store-1")
        help_, launch = (artifact("krnld", "test", name, f"/t/{name}-1") for name in ("help", "launch"))
        cloud = artifact("krnl-cloud", "lib", "krnl_cloud", "/t/cloud-1")
        chat = artifact("krnl-api", "test", "chat", "/t/chat-1")
        code, started, _ = self.rest(([help_, launch, store, cloud], 0), ([help_, launch, chat], 0))
        self.assertEqual(code, 0)
        self.assertEqual(started, ["krnl-store lib (niced)", "krnl-cloud lib", "krnld launch", "krnld help", "krnl-api chat",
                                   "doc tests"])

    def test_a_failed_build_fails_the_run(self):
        cloud = artifact("krnl-cloud", "lib", "krnl_cloud", "/t/cloud-1")
        for builds in ([([cloud], 101)], [([cloud], 0), ([], 101)]):
            code, _, out = self.rest(*builds)
            self.assertEqual(code, 101)
            self.assertIn("the build failed", out)

    def test_a_build_that_reports_no_test_programs_fails_the_run(self):
        cloud = artifact("krnl-cloud", "lib", "krnl_cloud", "/t/cloud-1")
        # A plain binary is not a test program.
        serve = artifact("krnl-api", "bin", "krnl-serve", "/t/krnl-serve", test=False)
        for builds in ([([], 0), ([cloud], 0)], [([cloud], 0), ([serve], 0)]):
            code, started, out = self.rest(*builds)
            self.assertEqual(code, 1)
            self.assertNotIn("doc tests", started)
            self.assertIn("Cargo reported no test programs", out)

    def test_the_slow_programs_are_ones_the_workspace_has(self):
        crates = os.path.join(os.path.dirname(core_tests.__file__), "../crates")
        for crate in core_tests.EARLY:
            self.assertTrue(os.path.exists(f"{crates}/{crate}/src/lib.rs"), crate)
        for name in core_tests.SLOW:
            crate, program = name.split()
            self.assertTrue(os.path.exists(f"{crates}/{crate}/" + ("src/lib.rs" if program == "lib" else f"tests/{program}.rs")), name)

    def test_the_rest_leaves_out_only_krnl_api_s_unit_tests(self):
        whole, programs = core_tests.REST
        self.assertEqual(whole, [*core_tests.WORKSPACE, "--exclude", "krnl-api"])
        self.assertEqual(programs, [*core_tests.WORKSPACE, "--bins", "--test", "*"])
        self.assertEqual(core_tests.API, ["-p", "krnl-api", "--lib"])

    def test_results_are_added_up(self):
        child = result(1, filtered=9)
        code, out = self.run_all(
            # A test that starts its own program again prints that one's result first.
            ("a", f"print({child!r}); print({result(9, ignored=1)!r})"),
            ("doc tests", f"print({result(0, ignored=2)!r}); print({result(3)!r})"),
            ("b", f"import os; assert os.getcwd() == os.path.realpath(os.environ['FOLDER']); print({result(5)!r})"))
        self.assertEqual(code, 0, out)
        self.assertIn("core tests: 17 passed, 0 failed, 3 ignored, in 3 programs", out)

    def test_a_program_that_hangs_is_named_before_it_ends(self):
        slow = "test api::hangs has been running for over 60 seconds"
        with tempfile.TemporaryDirectory() as folder:
            gate, seen = os.path.join(folder, "gate"), []
            os.mkfifo(gate)

            class Log(io.StringIO):
                def write(self, text):
                    written = super().write(text)
                    if text.startswith(f"krnl-cloud lib: {slow}"):
                        seen.append(self.getvalue())
                        open(gate, "w").close()
                    return written

            # It hangs until the log names the slow test. The alarm ends it, as a failure, if the log never does.
            program = (f"import signal; signal.alarm(20); print({slow!r}, flush=True); open({gate!r}).read(); "
                       f"print({result(1)!r})")
            with contextlib.redirect_stdout(Log()):
                runner = core_tests.Runner(1)
                runner.start("krnl-cloud lib", [sys.executable, "-c", program], folder, {})
                self.assertEqual(runner.finish(), 0)
        self.assertEqual(len(seen), 1)
        self.assertIn("core tests: started krnl-cloud lib\n", seen[0])
        self.assertNotIn("test result", seen[0])

    def test_any_failure_fails_the_run_and_the_others_still_run(self):
        for name, program in {
            "a failed test": f"import sys; print({result(1, failed=1)!r}); sys.exit(101)",
            "a crash after the result": f"import os; print({result(1)!r}, flush=True); os.abort()",
            "no result at all": "pass",
        }.items():
            with self.subTest(name):
                code, out = self.run_all((name, program), ("sound", f"print({result(5)!r})"))
                self.assertEqual(code, 1)
                self.assertIn(f"core tests: failed:\n  {name}\n", out)
                self.assertIn("=== sound", out)


if __name__ == "__main__":
    unittest.main()
