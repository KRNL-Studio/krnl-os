"""Fixture checks for bounded growth and interruptible soak ownership."""

from contextlib import contextmanager
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from soak_evidence import HEALTH_KEYS, validate
from soak_hosts import Host
from soak_peer import reap_owned
from soak_state import Journal, growth_findings, read, save, stop_hosts
from soak_work import Work


def sample(generation=2, rss=100, fds=30, wal=10, outbox=0, inbox=0):
    return {"generation": generation, "rss_bytes": rss, "fds": fds,
            "wal_bytes": wal, "outbox_depth": outbox, "inbox_bytes": inbox}


@contextmanager
def fixture_directory():
    root = Path(tempfile.mkdtemp(prefix="soak-test-"))
    try:
        yield root
    finally:
        for file in ("soak-progress.jsonl", "soak-summary.json", "soak-summary.md", "soak-config.json", "work.json",
                     "owned-core.json"):
            (root / file).unlink(missing_ok=True)
        root.rmdir()


class FakeCore:
    def __init__(self, down=False):
        self.running = True
        self.down = down

    def request_stop(self):
        if self.down:
            raise OSError("fixture SSH unavailable")
        self.running = False


class SoakTests(unittest.TestCase):
    def test_growth_and_recovery(self):
        samples = []
        for n in range(9):
            samples.append({"a": sample(rss=n * 16 * 1024**2, fds=3 * n, wal=n * 6 * 1024**2,
                                         outbox=n, inbox=n * 2 * 1024**2),
                            "b": sample(rss=n % 2 * 100 * 1024**2)})
        self.assertEqual(set(growth_findings(samples)), {
            "a:rss_bytes", "a:fds", "a:wal_bytes", "a:outbox_depth", "a:inbox_bytes",
        })
        samples[-1]["a"] = sample(generation=3)
        self.assertEqual(growth_findings(samples), [])

    def test_growth_uses_queue_peaks_and_matching_launch_slots(self):
        history = [
            {"a": {**sample(generation=n, fds=30 + n * 3), "generation_age": 0}}
            for n in range(9)
        ]
        self.assertEqual(growth_findings(history, {"a": {"inbox_depth": 5000}}),
                         ["a:fds", "a:inbox_depth"])

    def test_resume_recovers_last_complete_cycle(self):
        with fixture_directory() as root:
            journal = Journal(root)
            journal.append("cycle", cycle=1, outcome="pass")
            with journal.path.open("ab") as target:
                target.write(b'{"kind":"cycle","cycle":2')
            resumed = Journal(root)
            resumed.append("interruption", gap_seconds=15, reason="resume")
            resumed.append("cycle", cycle=2, outcome="pass")
            self.assertEqual([e["cycle"] for e in resumed.events if e["kind"] == "cycle"], [1, 2])
            self.assertEqual(resumed.events[1]["gap_seconds"], 15)

    def test_stop_checks_both_hosts_and_retries_only_pending(self):
        a, b = FakeCore(down=True), FakeCore()
        self.assertEqual(stop_hosts({"a": a, "b": b}), ["a"])
        self.assertTrue(a.running)
        self.assertFalse(b.running)
        a.down = False
        self.assertEqual(stop_hosts({"a": a}), [])
        self.assertFalse(a.running)

    def test_stop_never_signals_a_reused_pid(self):
        with fixture_directory() as root:
            save(root / "owned-core.json", {"pid": 42, "start": "old launch"})
            with patch("soak_peer.birth", return_value="new launch"), patch("soak_peer.os.kill") as kill:
                reap_owned(root)
                kill.assert_not_called()
            self.assertFalse((root / "owned-core.json").exists())

    def test_disconnect_reaps_the_channel_after_its_input_breaks(self):
        from unittest.mock import Mock

        host = Host("mac", {}, True, 30)
        channel = host.process = Mock()
        channel.stdin.close.side_effect = BrokenPipeError
        host.disconnect()
        channel.wait.assert_called_once_with(timeout=4)
        channel.stdout.close.assert_called_once()
        self.assertIsNone(host.process)

    def test_recovery_reads_committed_marker_before_replaying(self):
        with fixture_directory() as root:
            path = root / "work.json"
            a, b = FakeCore(), FakeCore()
            a.rows = []
            run = SimpleNamespace(hosts={"a": a, "b": b}, config={"timeout": 1}, work={})
            run.save_work = lambda: save(path, run.work)

            def write_then_lose_reply():
                a.rows.append("row")
                raise OSError("lost the mutation response")

            with self.assertRaises(OSError):
                Work(run).once("row", lambda: None, write_then_lose_reply)
            run.work = read(path)
            self.assertEqual(Work(run).once("row", lambda: a.rows[0], write_then_lose_reply), "row")
            self.assertEqual(a.rows, ["row"])

    def test_completed_release_requires_paths_same_heads_and_clean_cleanup(self):
        def fixture(root, duration=86400, relay=True, same_heads=True, stopped=True):
            head = "1" * 40
            artifact = {"head": head, "core_sha256": "2" * 64, "probe_sha256": "3" * 64,
                        "queue_probe_sha256": "4" * 64}
            expected = {"mac": artifact, "rog": artifact}
            config = {"leg": "physical", "sides": ["mac", "rog"], "artifacts": expected,
                      "duration": duration, "timeout": 5}
            save(root / "soak-config.json", config)
            journal = Journal(root)
            start = journal.append("started")
            start["unix"] -= duration
            for cycle in range(1, 11):
                template = {key: 0 for key in HEALTH_KEYS}
                template.update(running=True, messages={}, heads=[["route", cycle, "hash", 0]],
                                outbox=1, sealed_through=1, dirty=0, jobs=0, staged_bytes=0)
                health = {"mac": template, "rog": dict(template)}
                if cycle == 3 and not same_heads:
                    health["rog"]["heads"] = [["route", 1, "hash", 0]]
                method = ("restart", "held-pause", "relay", "direct")[(cycle - 1) % 4]
                path = {"relay": int(relay)} if method == "relay" else {"direct": 1}
                journal.append("cycle", cycle=cycle, outcome="pass", health=health,
                               method=method, forced_relay=method == "relay", held_seconds=4,
                               path_pulls=path, all_committed_path_pulls=path, sampled_peaks={},
                               restart_confirmed=method != "held-pause", convergence_seconds=1,
                               entries=[{}, {}], attachments=2 if cycle == 10 else 0)
            journal.append("finished", active_seconds=duration)
            journal.append("cleanup", completed=True, pending=[] if stopped else ["rog"])
            journal.path.write_text("".join(json.dumps(e) + "\n" for e in journal.events))
            journal.summary(config)
            return expected

        for args, error in (
            ({}, None), ({"duration": 3600}, "24-hour"), ({"relay": False}, "forced-relay pull"),
            ({"same_heads": False}, "unmatched heads"), ({"stopped": False}, "cleanup"),
        ):
            with self.subTest(args=args), fixture_directory() as root:
                expected = fixture(root, **args)
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        validate(root, "physical", expected)
                else:
                    self.assertIn("10 passed physical cycles", validate(root, "physical", expected))
                    expected["rog"] = {**expected["rog"], "core_sha256": "5" * 64}
                    with self.assertRaisesRegex(ValueError, "binary hashes"):
                        validate(root, "physical", expected)


if __name__ == "__main__":
    unittest.main()
