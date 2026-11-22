"""Checks that allowed migration differences cannot conceal loss of fixture rows."""

import unittest

from upgrade_matrix_core import FORM, RELATION, compare_sql, storage_delta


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


if __name__ == "__main__":
    unittest.main()
