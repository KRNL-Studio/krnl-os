import contextlib
import fcntl
import io
import os
import runpy
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("clean-builds.py")
DAY = 24 * 60 * 60


class CleanBuildsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        # git prints real paths, and a Mac's temporary folder is behind a link.
        self.root = Path(directory.name).resolve()
        self.main = self.root / "main"
        # The script looks at the repository it is in, so give the fixture a copy.
        tools = self.main / "krnl/tools"
        tools.mkdir(parents=True)
        (tools / SCRIPT.name).write_text(SCRIPT.read_text())
        self.git("init", "-q", "--template=")
        self.git("add", ".")
        self.git("commit", "-qm", "Base")
        self.script = runpy.run_path(str(tools / SCRIPT.name))

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
                        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args], cwd=self.main, check=True)

    def build(self, name, days, marked=True):
        """A worktree with a target folder that a build last wrote to some days ago."""
        worktree = self.root / name
        self.git("worktree", "add", "-q", "--detach", str(worktree))
        target = worktree / "krnl/target"
        self.fill(target, days, marked)
        return target

    def fill(self, target, days, marked=True):
        deps = target / "debug/deps"
        deps.mkdir(parents=True)
        (target / "debug/.cargo-lock").touch()
        (deps / "libkrnl.rlib").write_bytes(b"x" * 100_000)
        if marked:
            (target / "CACHEDIR.TAG").write_text(self.script["MARK"] + "\n# made by cargo\n")
        for folder in (deps, target / "debug", target):
            os.utime(folder, (time.time() - days * DAY,) * 2)

    def run_script(self, *arguments):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(self.script["main"](list(arguments)), 0)
        return output.getvalue()

    def test_lists_old_output_and_deletes_only_when_asked(self):
        old, new = self.build("old", 3), self.build("new", 1)
        listed = self.run_script()
        self.assertIn(str(old), listed)
        self.assertNotIn(str(new), listed)
        self.assertTrue(old.exists())
        self.run_script("--delete")
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())
        # The worktree itself stays, and is as clean as it was.
        self.assertTrue((self.root / "old/krnl/tools" / SCRIPT.name).exists())

    def test_the_age_can_be_set(self):
        target = self.build("work", 1)
        self.assertIn(str(target), self.run_script("--days", "0.5"))

    def test_a_new_artifact_deep_inside_counts_as_a_build(self):
        target = self.build("work", 9)
        (target / "debug/deps/libnew.rlib").touch()
        self.assertNotIn(str(target), self.run_script())

    def test_leaves_a_folder_cargo_is_building_in(self):
        target = self.build("work", 3)
        with open(target / "debug/.cargo-lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.run_script("--delete")
            self.assertTrue(target.exists())
        self.run_script("--delete")
        self.assertFalse(target.exists())

    def test_leaves_what_cargo_did_not_mark_and_links(self):
        unmarked = self.build("unmarked", 3, marked=False)
        shared = self.root / "shared"
        self.fill(shared, 3)
        self.git("worktree", "add", "-q", "--detach", str(self.root / "linked"))
        (self.root / "linked/krnl/target").symlink_to(shared)
        self.run_script("--delete")
        self.assertTrue(unmarked.exists())
        self.assertTrue(shared.exists())


if __name__ == "__main__":
    unittest.main()
