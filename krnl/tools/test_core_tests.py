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
            code = core_tests.run_all([(name, [sys.executable, "-c", program], folder, {"FOLDER": folder})
                                       for name, program in jobs], 2)
        return code, out.getvalue()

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
        found = core_tests.programs("\n".join([
            "not JSON",
            json.dumps({"reason": "build-finished", "success": True}),
            artifact("krnl-api", "lib", "krnl_api", None),
            artifact("krnl-api", "bin", "krnl-serve", "/t/krnl-serve", test=False),
            artifact("krnl-api", "bin", "krnl-serve", "/t/deps/krnl_serve-1"),
            artifact("krnl-api", "test", "chat", "/t/deps/chat-1"),
            artifact("krnl-cloud", "lib", "krnl_cloud", "/t/deps/krnl_cloud-1"),
        ]))
        self.assertEqual(found, {
            "/t/deps/krnl_serve-1": ("krnl-api krnl-serve (program)", "/krnl/crates/krnl-api"),
            "/t/deps/chat-1": ("krnl-api chat", "/krnl/crates/krnl-api"),
            "/t/deps/krnl_cloud-1": ("krnl-cloud lib", "/krnl/crates/krnl-cloud"),
        })
        self.assertEqual(core_tests.slowest_first(found)[0][0], "/t/deps/krnl_cloud-1")
        self.assertEqual(sorted(core_tests.slowest_first(found)), sorted(found.items()))

    def test_the_slow_programs_are_ones_the_workspace_has(self):
        crates = os.path.join(os.path.dirname(core_tests.__file__), "../crates")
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

    def test_a_failed_build_stops_before_any_test(self):
        failed = mock.Mock(returncode=101, stdout="")
        with mock.patch.object(core_tests.subprocess, "run", return_value=failed), self.assertRaises(SystemExit) as stop:
            core_tests.build(core_tests.API)
        self.assertEqual(stop.exception.code, 101)


if __name__ == "__main__":
    unittest.main()
