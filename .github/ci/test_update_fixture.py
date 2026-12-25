import os
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "krnl/tools/update-test.sh"

# Stands in for `npx --yes @tauri-apps/cli ...`. Packing 0.0.1 waits until 0.0.2's build has started,
# so a script that did one after the other would never finish.
NPX = r"""#!/bin/bash
set -e
state=$FIXTURE_STATE
shift 2
command=$1; shift
config=; key=; file=; packs=
while [ $# -gt 0 ]; do
  case $1 in
    --config) config=$2; shift ;;
    -w) key=$2; shift ;;
    --bundles) packs=$2; shift ;;
    --private-key-path|--password|--app-version) shift ;;
  esac
  file=$1; shift
done
if [ "$command" = signer ]; then
  if [ -n "$key" ]; then echo private > "$key"; echo public > "$key.pub"; else echo signed > "$file.sig"; fi
  exit
fi
version=$(basename "$config" .json)
target=${CARGO_TARGET_DIR:-$state/target}
if [ "$command" = build ]; then
  if [ "$FIXTURE_FAULT-$version" = building-0.0.2 ]; then
    while [ ! -e "$state/packing" ]; do [ -d "$state" ] || exit 1; /bin/sleep 0.05; done
    exit 1
  fi
  mkdir -p "$target/release"
  echo "program $version" > "$target/release/krnl-desktop"
  [ "$version" != 0.0.2 ] || touch "$state/new-started"
fi
if [ "$command" = bundle ]; then
  touch "$state/packing"
  while [ ! -e "$state/new-started" ]; do [ -d "$state" ] || exit 1; /bin/sleep 0.05; done
  echo "the packing log"
  [ "$FIXTURE_FAULT" != packing ] || { echo "$version" >> "$state/tries"; exit 1; }
fi
if [ -n "$packs" ]; then
  echo "$version" >> "$state/tries"
  [ "$FIXTURE_FAULT" != download ] || [ "$(grep -c "$version" "$state/tries")" -gt 1 ] || exit 1
  echo "$version ${TMPDIR:-shared} ${XDG_CACHE_HOME:-shared} $target" >> "$state/packed"
  out="$target/release/bundle/appimage"
  mkdir -p "$out"
  cp "$target/release/krnl-desktop" "$out/KRNL OS_${version}_amd64.AppImage"
  echo signed > "$out/KRNL OS_${version}_amd64.AppImage.sig"
fi
"""


@unittest.skipUnless(sys.platform == "linux", "packs AppImages, with Linux's bash")
class UpdateFixture(unittest.TestCase):
    def build(self, fault="", **options):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        tools = {
            "npx": NPX,
            "uname": "#!/bin/sh\necho Linux\n",
            # The wait before another try.
            "sleep": "#!/bin/sh\n",
            "cargo": '#!/bin/sh\necho "{}"\n',
            "node": '#!/bin/sh\ncat > /dev/null\nprintf %s "$FIXTURE_STATE/target"\n',
        }
        (root / "bin").mkdir()
        for name, body in tools.items():
            (root / "bin" / name).write_text(body)
            (root / "bin" / name).chmod(0o755)
        env = {"PATH": f"{root}/bin:{os.environ['PATH']}", "HOME": str(root), "FIXTURE_STATE": str(root),
               "FIXTURE_FAULT": fault}
        done = subprocess.run(["bash", str(SCRIPT), "build", str(root / "out")], env=env, capture_output=True,
                              text=True, timeout=30, **options)
        return root, done

    def test_the_two_appimages_are_packed_side_by_side_and_apart(self):
        root, done = self.build()
        self.assertEqual(done.returncode, 0, done.stderr)
        out = root / "out"
        self.assertEqual((out / "old.AppImage").read_text(), "program 0.0.1\n")
        self.assertEqual((out / "serve/app.AppImage").read_text(), "program 0.0.2\n")
        # What the test's other half reads, and neither the keys nor the packing folder.
        self.assertEqual(sorted(path.name for path in out.iterdir()),
                         ["old.AppImage", "other.sig", "pinned.sig", "replay.sig", "serve", "unversioned.sig"])
        packed = {line.split()[0]: line.split()[1:] for line in (root / "packed").read_text().splitlines()}
        self.assertEqual(packed.keys(), {"0.0.1", "0.0.2"})
        for old, new in zip(packed["0.0.1"], packed["0.0.2"]):
            self.assertNotEqual(old, new, "the two share a temporary, cache or target folder")

    def test_a_version_that_fails_to_pack_fails_the_build(self):
        root, done = self.build("packing")
        self.assertEqual(done.returncode, 1)
        self.assertIn("the packing log", done.stdout)
        self.assertIn("packing 0.0.1 failed", done.stderr)
        self.assertEqual((root / "tries").read_text().split().count("0.0.1"), 3)
        self.assertFalse((root / "out/old.AppImage").exists())

    def test_a_failed_download_of_the_bundlers_tools_is_tried_again(self):
        root, done = self.build("download")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(sorted((root / "tries").read_text().split()), ["0.0.1", "0.0.1", "0.0.2", "0.0.2"])
        self.assertEqual((root / "out/old.AppImage").read_text(), "program 0.0.1\n")
        self.assertEqual((root / "out/serve/app.AppImage").read_text(), "program 0.0.2\n")

    def test_a_second_build_that_fails_stops_the_first_from_packing(self):
        # Nothing touches new-started here, so this would hang if the script waited for the packing. Every
        # process it starts holds the pipe's other end, so the pipe closes only when all of them have ended.
        ended, held = os.pipe()
        self.addCleanup(os.close, ended)
        try:
            root, done = self.build("building", pass_fds=[held])
        finally:
            os.close(held)
        self.assertEqual(done.returncode, 1, done.stderr)
        self.assertTrue((root / "packing").exists())
        self.assertTrue(select.select([ended], [], [], 10)[0], "the first version is still being packed")


if __name__ == "__main__":
    unittest.main()
