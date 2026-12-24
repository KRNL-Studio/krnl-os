import io
import json
import os
import runpy
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path


ACTION = Path(__file__).resolve().parents[1] / "actions" / "release-transfer"
unpack = runpy.run_path(str(ACTION / "unpack.py"))["unpack"]


class ReleaseTransferTests(unittest.TestCase):
    def test_extracts_files_and_merges_signatures_without_overwriting(self):
        with tempfile.TemporaryDirectory() as root:
            archive = Path(root) / "files.tar"
            output = Path(root) / "packages"
            for name in ("deb/KRNL OS.deb", "deb/KRNL OS.deb.sig"):
                with tarfile.open(archive, "w") as bundle:
                    member = tarfile.TarInfo(name)
                    body = name.encode()
                    member.size = len(body)
                    bundle.addfile(member, io.BytesIO(body))
                unpack(archive, output)

            self.assertEqual((output / "deb/KRNL OS.deb").read_bytes(), b"deb/KRNL OS.deb")
            self.assertEqual((output / "deb/KRNL OS.deb.sig").read_bytes(), b"deb/KRNL OS.deb.sig")
            with self.assertRaises(FileExistsError):
                unpack(archive, output)

    def test_cleanup_deletes_only_versions_owned_by_the_run(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            versions = "orgs/fixture/packages/container/krnl-os-staging/versions"
            gh = root / "gh"
            gh.write_text("""#!/bin/bash
set -eu
case "$*" in
  "api --paginate $VERSIONS --jq "*) jq -r "$5" "$FIXTURE/versions.json" ;;
  "api -X DELETE $VERSIONS/$REFUSED") exit 1 ;;
  "api -X DELETE $VERSIONS/"*) printf '%s\n' "${4##*/}" >> "$FIXTURE/deleted" ;;
  *) exit 1 ;;
esac
""")
            gh.chmod(0o755)
            fixtures = {
                1: ["42-1-ui"],
                2: ["42-2-ui", "42-3-ui"],
                3: ["421-1-ui"],
                4: ["42-2-live", "43-1-live"],
                5: [],
            }
            (root / "versions.json").write_text(json.dumps([
                {"id": version, "metadata": {"container": {"tags": tags}}}
                for version, tags in fixtures.items()
            ]))
            # The second time GitHub refuses the first version. The other still goes, and the run says which stayed.
            for refused, gone in (("none", ["1", "2"]), ("1", ["2"])):
                with self.subTest(refused=refused):
                    (root / "deleted").unlink(missing_ok=True)
                    done = subprocess.run(
                        ["bash", str(ACTION / "cleanup.sh"), "Fixture/KRNL-OS", "42"],
                        env={**os.environ, "PATH": f"{root}:{os.environ['PATH']}",
                             "FIXTURE": str(root), "VERSIONS": versions, "REFUSED": refused},
                        capture_output=True, text=True,
                    )
                    self.assertEqual((root / "deleted").read_text().splitlines(), gone)
                    self.assertEqual(done.returncode, 0 if refused == "none" else 1)
                    self.assertEqual("versions: 1\n" in done.stderr, refused == "1")

    def test_rejects_paths_outside_the_destination_and_links(self):
        with tempfile.TemporaryDirectory() as root:
            archive = Path(root) / "files.tar"
            output = Path(root) / "packages"
            for name, kind in (("../outside", tarfile.REGTYPE), ("/outside", tarfile.REGTYPE),
                               ("link", tarfile.SYMTYPE), ("link", tarfile.LNKTYPE)):
                with self.subTest(name=name, kind=kind):
                    with tarfile.open(archive, "w") as bundle:
                        member = tarfile.TarInfo(name)
                        member.type = kind
                        member.linkname = "../outside"
                        bundle.addfile(member)
                    with self.assertRaises(ValueError):
                        unpack(archive, output)
                    self.assertFalse((Path(root) / "outside").exists())


if __name__ == "__main__":
    unittest.main()
