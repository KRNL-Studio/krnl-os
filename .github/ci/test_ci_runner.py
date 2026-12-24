import contextlib
import fcntl
import io
import os
import runpy
import shutil
import socket
import subprocess
import tempfile
import threading
import tty
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().with_name("runner")
START = RUNNER / "job-start.sh"
GIB = 1024**3


class Ended(threading.Event):
    """The broker's stop signal. Its polls return at once, so no test waits on a clock."""

    def wait(self, timeout=None):
        return super().wait(None if timeout is None else 0)


class VolumeTests(unittest.TestCase):
    def test_the_kernel_mounts_the_volume_after_a_check(self):
        lines = (RUNNER / "krnl-ci-volume.service").read_text().splitlines()
        unit = dict(line.split("=", 1) for line in lines if line.startswith("Exec"))
        self.assertIn("/usr/sbin/e2fsck -p", unit["ExecStartPre"])
        self.assertRegex(unit["ExecStart"], r"^/usr/bin/env sudo -n mount -o loop,rw,discard,nosuid,nodev,noexec ")
        self.assertRegex(unit["ExecStop"], r"^/usr/bin/env sudo -n umount ")


class SeedTests(unittest.TestCase):
    def test_a_guest_never_runs_ubuntus_own_updates_beside_a_job(self):
        work = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, work)
        runner = runpy.run_path(str(RUNNER / "ci-runner.py"))
        seed, use = runner["seed"], runner["seed"].__globals__
        use["run"] = lambda *_, **__: None
        seed({key: work / key for key in ("cloud", "meta", "network", "seed", "state")}, "2204")
        # bootcmd runs before systemd starts its timers. runcmd is too late.
        early = (work / "cloud").read_text().split("\nbootcmd:\n")[1].split("\nruncmd:\n")[0]
        masked = early.strip("- []\n").split(", ")
        self.assertEqual(masked[:3], ["systemctl", "mask", "--now"])
        self.assertLessEqual({"apt-daily.timer", "apt-daily-upgrade.timer", "unattended-upgrades.service"}, set(masked[3:]))


class BrokerTests(unittest.TestCase):
    """A job that waits for a slot is told why, on the host and in its own log."""

    def setUp(self):
        self.runner = runpy.run_path(str(RUNNER / "ci-runner.py"))
        self.control = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.control)
        self.free = 100 * GIB
        self.use = self.runner["broker"].__globals__
        self.looked = threading.Semaphore(0)
        self.use.update(CONTROL=self.control, free_space=self.free_space)
        self.ended = Ended()
        self.log = io.StringIO()

    def free_space(self):
        self.looked.release()
        return self.free

    @contextlib.contextmanager
    def job(self, asks):
        """A guest whose job has asked for a slot. Yields the guest's end of the port."""
        path = self.control / "admit.sock"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as port, contextlib.redirect_stdout(self.log):
            port.bind(str(path))
            port.listen()
            broker = threading.Thread(target=self.runner["broker"], args=("2604", path, self.ended))
            broker.start()
            try:
                guest, _ = port.accept()
                with guest:
                    guest.settimeout(20)
                    guest.sendall(asks)
                    yield guest
            finally:
                self.ended.set()
                broker.join()

    def lock(self, number):
        slot = (self.control / f"slot-{number}.lock").open("a")
        self.addCleanup(slot.close)
        fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return slot

    def test_a_job_that_need_not_wait_is_told_only_to_start(self):
        with self.job(b"JW") as guest:
            self.assertEqual(guest.recv(1), b"Y")
            # The slot is held for as long as the guest runs.
            with self.assertRaises(BlockingIOError):
                self.lock(1)
        self.assertEqual(self.log.getvalue(), "")

    def test_a_job_waiting_for_disk_space_says_so_once(self):
        self.free = 41 * GIB
        with self.job(b"JW") as guest:
            self.assertEqual(guest.recv(1), b"D")
            self.free = self.runner["RESERVE"]
            self.assertEqual(guest.recv(1), b"Y")
        self.assertEqual(self.log.getvalue().splitlines(), [
            "krnl-2604: a job is waiting: 41.0 GiB is free on the workstation SSD, and jobs start at 60 GiB",
            "krnl-2604: the waiting job has a slot now",
        ])

    def test_a_job_waiting_for_a_slot_says_so_and_gets_the_next_one(self):
        first, _second = self.lock(1), self.lock(2)
        with self.job(b"JW") as guest:
            self.assertEqual(guest.recv(1), b"S")
            first.close()
            self.assertEqual(guest.recv(1), b"Y")
        self.assertIn("krnl-2604: a job is waiting: both build slots are taken\n", self.log.getvalue())

    def test_an_image_with_the_older_script_gets_only_its_answer(self):
        self.free = 0
        with self.job(b"J") as guest:
            # By its second look the host has said why, so a letter would come before the answer.
            for _ in range(2):
                self.assertTrue(self.looked.acquire(timeout=20))
            self.assertIn("a job is waiting", self.log.getvalue())
            self.free = 100 * GIB
            self.assertEqual(guest.recv(1), b"Y")


class JobStartTests(unittest.TestCase):
    """job-start.sh, on a terminal in place of the guest's port."""

    def start(self, answers):
        host, port = os.openpty()
        self.addCleanup(os.close, host)
        self.addCleanup(os.close, port)
        tty.setraw(port)
        script = START.read_text()
        self.assertEqual(script.count("/dev/virtio-ports/krnl-ci-admit"), 1)
        os.write(host, answers)
        done = subprocess.run(["bash", "-c", script.replace("/dev/virtio-ports/krnl-ci-admit", os.ttyname(port))],
                              capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=60)
        self.assertEqual(os.read(host, 16), b"JW")
        return done.returncode, done.stdout.splitlines()

    def test_it_prints_each_reason_and_starts_when_told(self):
        self.assertEqual(self.start(b"Y"), (0, []))
        code, said = self.start(b"DSY")
        self.assertEqual(code, 0)
        self.assertEqual(len(said), 2)
        self.assertIn("short of free disk", said[0])
        self.assertIn("Every build slot", said[1])

    def test_any_other_answer_fails_the_job(self):
        self.assertEqual(self.start(b"N"), (1, []))


if __name__ == "__main__":
    unittest.main()
