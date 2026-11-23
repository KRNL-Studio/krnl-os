"""Checks that allowed migration differences cannot conceal loss of fixture rows."""

from pathlib import Path
from tempfile import mkdtemp
import unittest

from upgrade_matrix_core import DIGEST, FORM, RELATION, compare_sql, discard_profile, export_evidence, storage_delta
from upgrade_matrix_enrollment import enrollment_delta
from upgrade_matrix_projection import portable_export


def table(columns, records, **fields):
    return {"columns": columns.split(), "records": records, **fields}


class StorageProofTests(unittest.TestCase):
    def test_exact_rows_include_binary_cells_and_multiplicity(self):
        original = {"fileChunks": table("id n bytes", [["id", "0", "digest"], ["id", "1", "other"]])}
        updated = {"fileChunks": table("id n bytes", [["id", "0", "digest"], ["id", "1", "altered"]])}
        self.assertEqual(compare_sql(original, updated)["fileChunks"]["missing"], 1)
        self.assertFalse(compare_sql(original, original))

    def test_form_projection_requires_exact_moved_publication(self):
        original = {
            "ops": table("tbl field", [["form", "token"]], classes={"10131/token": [["form", "token"]]}),
            "databaseForms": table("id created doc ix_tokenHash_v ix_tokenHash_t",
                                   [["id", "time", "old", "lookup", "type"]],
                                   retained=["row"], publications=["credential"]),
        }
        upgraded = {
            "ops": table("tbl field", []),
            "databaseForms": table("id created doc", [["id", "time", "new"]], retained=["row"]),
            "databaseFormPublications": table("formId token", [["id", "token"]], publications=["credential"]),
        }
        self.assertFalse(storage_delta(original, upgraded, [FORM])[0])
        self.assertTrue(storage_delta(original, upgraded, [])[0])
        upgraded["databaseFormPublications"]["publications"] = ["mangled"]
        self.assertIn("databaseForms", storage_delta(original, upgraded, [FORM])[0])

    def test_derived_edge_ops_can_go_only_if_material_edges_survive(self):
        original = {
            "ops": table("tbl field", [["relation", "op"]], classes={"10120/targetId": [["relation", "op"]]}),
            "databaseRelationEdges": table("id doc", [["edge", "data"]]),
        }
        derived = {**original, "ops": table("tbl field", [])}
        self.assertFalse(storage_delta(original, derived, [RELATION])[0])
        derived["databaseRelationEdges"] = table("id doc", [])
        self.assertEqual(set(storage_delta(original, derived, [RELATION])[0]), {"ops", "databaseRelationEdges"})

    def test_interrupted_startup_can_resume_on_the_next_digest_day(self):
        issue = ["issue", "keep"]
        digest = ["digest", "today"]
        with_digest = {
            "ops": table("id field", [issue, digest], classes={"10020/title": [issue], "10340/day": [digest]}),
            "staleDigests": table("id created doc", [["digest", "time", "current day"]]),
        }
        without_digest = {
            "ops": table("id field", [issue], classes={"10020/title": [issue]}),
            "staleDigests": table("id created doc", []),
        }
        for before, after in ((with_digest, without_digest), (without_digest, with_digest)):
            self.assertFalse(storage_delta(before, after, [DIGEST], independent_boot=True)[0])
            self.assertTrue(storage_delta(before, after, [], independent_boot=True)[0])
        without_digest["ops"] = table("id field", [])
        self.assertEqual(set(storage_delta(with_digest, without_digest, [DIGEST], independent_boot=True)[0]), {"ops"})

    def test_export_evidence_retains_counts_and_detects_a_changed_row(self):
        snapshot = {"export_available": True, "rows": {"issues": [{"title": "original"}]},
                    "attachments": {}, "direct": {"issue": {"title": "original"}}, "files": {}, "read_errors": {}}
        original = export_evidence(snapshot)
        self.assertEqual(original["rows"]["issues"]["rows"], 1)
        self.assertNotIn("original", str(original))
        snapshot["rows"]["issues"][0]["title"] = "changed"
        changed = export_evidence(snapshot)
        self.assertEqual(changed["rows"]["issues"]["rows"], 1)
        self.assertNotEqual(changed["rows"]["issues"]["sha256"], original["rows"]["issues"]["sha256"])

    def test_profile_cleanup_removes_known_files_and_preserves_evidence(self):
        root = Path(mkdtemp(prefix="upgrade-cleanup-"))
        profile = root / "historical"
        sync = profile / "krnl.db.sync"
        sync.mkdir(parents=True)
        files = [profile / "krnl.db", profile / "krnl.db-wal", sync / "sync.db"]
        evidence = root / "before.json"
        other = profile / "future-file"
        try:
            for path in (*files, evidence, other):
                path.write_bytes(b"value")
            self.assertEqual(discard_profile(profile), 15)
            self.assertTrue(all(not path.exists() for path in files))
            self.assertEqual(evidence.read_bytes(), b"value")
            self.assertEqual(other.read_bytes(), b"value")
        finally:
            for path in (*files, evidence, other):
                path.unlink(missing_ok=True)
            if sync.exists():
                sync.rmdir()
            profile.rmdir()
            root.rmdir()

    def test_enrollment_allows_new_signed_grants_with_every_historical_grant_intact(self):
        before = {"grants": table("id doc", [["old", "keep"]])}
        after = {"grants": table("id doc", [["old", "keep"], ["new", "projection"]])}
        self.assertEqual(enrollment_delta(before, after, captured=True), ({}, 1))
        self.assertIn("grants", enrollment_delta(before, after, captured=False)[0])
        after["grants"]["records"].pop(0)
        self.assertIn("grants", enrollment_delta(before, after, captured=True)[0])

    def test_pair_projection_preserves_derived_edge_endpoints_and_portable_rows(self):
        source = {"docLinks": [{"_id": "old", "_creationTime": 1, "fromId": "a", "toId": "b"}],
                  "issues": [{"_id": "i", "title": "Keep this title"}],
                  "runs": [{"_id": "r", "status": "queued", "deviceKeyId": "source-only"}]}
        replica = {"docLinks": [{"_id": "derived", "_creationTime": 22, "fromId": "a", "toId": "b"}],
                   "issues": [{"_id": "i", "title": "Keep this title"}],
                   "runs": [{"_id": "r", "status": "queued"}]}
        self.assertEqual(portable_export(source), portable_export(replica))
        replica["docLinks"][0]["toId"] = "incorrect"
        self.assertNotEqual(portable_export(source), portable_export(replica))


if __name__ == "__main__":
    unittest.main()
