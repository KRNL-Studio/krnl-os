import unittest
from unittest.mock import patch

from upgrade_matrix_core import Probe, storage_delta, text_cell


class StorageDeltaTests(unittest.TestCase):
    def snapshot(self, **meta):
        probe = Probe("fixture", 1)
        lines = ["T\tmeta", "C\tkey\tvalue"]
        lines.extend(f"R\t{text_cell(key)}\t{text_cell(value)}" for key, value in meta.items())
        with patch.object(probe, "run", return_value=lines):
            return probe.snapshot(None)

    def test_only_journal_bookkeeping_is_ignored_after_snapshot_hashing(self):
        before = self.snapshot(device="kept")
        after = self.snapshot(
            device="kept", compact_ops_backfill_seq="50000", legacy_ops_incomplete="1", hosted_compact_journal="1",
            hosted_single_writer_confirmed="1", hosted_journal_opened_locally="1",
        )
        self.assertEqual(storage_delta(before, after, ())[0], {})
        changed = self.snapshot(device="changed", compact_ops_backfill_seq="50000")
        self.assertEqual(storage_delta(before, changed, ())[0]["meta"]["missing"], 1)


if __name__ == "__main__":
    unittest.main()
