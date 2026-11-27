import io
import runpy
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
