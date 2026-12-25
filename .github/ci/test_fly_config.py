"""fly.prod.toml, the config os.krnl.studio runs on (docs/fly.md).

It must serve production's hosts with WorkOS sign-in and remote MCP at the public origin, name its
own volume and require an explicit app. Other settings match the pilot template in fly.toml. A change to one that is not made to the other fails here.
"""

import re
import tomllib
import unittest
from fnmatch import fnmatch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "https://os.krnl.studio"
HOSTS = ["os.krnl.studio", "www.os.krnl.studio", "atlas.krnl.studio"]
# Settings production sets differently from the pilot, and why.
OWN = {
    "KRNL_PUBLIC_ORIGIN",  # the production origin
    "KRNL_ALLOWED_HOSTS",  # the three production hosts
    "ATLAS_PUBLIC_URL",  # the pilot derives it; production names it
    "KRNL_AUTH_MODE",  # the pilot's comes from a secret; production signs in with WorkOS
    "KRNL_WORKOS_DELETE_LOGINS",  # production may delete WorkOS logins (owner's decision); the pilot must not
}


def load(name):
    with open(ROOT / name, "rb") as file:
        return tomllib.load(file)


class ProductionFlyConfigTests(unittest.TestCase):
    def setUp(self):
        self.prod = load("fly.prod.toml")
        self.pilot = load("fly.toml")

    def test_production_restore_targets_the_live_app_and_reuses_its_signed_image(self):
        runbook = (ROOT / "docs/fly.md").read_text()
        restore = runbook.split("### Restoring production for real", 1)[1].split("\n###", 1)[0]
        commands = re.findall(r"`(fly [^`]+)`", restore)
        for command in commands:
            self.assertIn("--config fly.prod.toml -a krnl-os-next", command)
        self.assertTrue(any(c.startswith("fly machine destroy ") for c in commands))
        deploy, = [c for c in commands if c.startswith("fly deploy ")]
        self.assertIn("--image registry.fly.io/krnl-os-next@sha256:", deploy)
        self.assertNotIn("`fly.toml`", restore)

    def test_restore_sizes_the_new_volume_before_stopping_production(self):
        runbook = (ROOT / "docs/fly.md").read_text()
        restore = runbook.split("### Restoring production for real", 1)[1]
        before_stop, _ = restore.split("fly machine stop", 1)
        sizing, create = before_stop.split("fly volumes create", 1)
        self.assertIn("`.ok`", sizing)
        self.assertIn("2 × databaseBytes + bytes + 64 MiB", sizing)
        self.assertIn("2 × bytes + 64 MiB", sizing)
        self.assertIn("--max-import-bytes", sizing)
        self.assertIn("--size <size-gb>", create)

    def test_it_serves_production_s_hosts_at_its_origin(self):
        env = self.prod["env"]
        self.assertEqual(env["KRNL_PUBLIC_ORIGIN"], ORIGIN)
        self.assertEqual(env["KRNL_ALLOWED_HOSTS"].split(","), HOSTS)
        self.assertEqual(env["ATLAS_PUBLIC_URL"], ORIGIN, "remote MCP would answer 503 or name another host")
        self.assertEqual(env["KRNL_AUTH_MODE"], "workos")
        # Deleting an account deletes its WorkOS login only once the owner turns it on,
        # and never on the pilot, whose people's WorkOS logins are not its own.
        self.assertIn(env.get("KRNL_WORKOS_DELETE_LOGINS"), (None, "1"))
        self.assertNotIn("KRNL_WORKOS_DELETE_LOGINS", self.pilot["env"])

    def test_it_names_no_app_and_no_volume_of_the_pilot(self):
        # The pilot template names the live app. Require an explicit app with the production config.
        self.assertNotEqual(self.prod["app"], self.pilot["app"])
        self.assertIn("undecided", self.prod["app"])
        self.assertNotEqual(self.prod["mounts"]["source"], self.pilot["mounts"]["source"])
        self.assertEqual(self.prod["mounts"]["destination"], "/data")

    def test_it_keeps_no_secret(self):
        for name in self.prod["env"]:
            for word in ("KEY", "SECRET", "TOKEN", "PASSWORD"):
                self.assertNotIn(word, name, f"{name} belongs in fly secrets")

    def test_everything_else_matches_the_pilot(self):
        prod = {k: v for k, v in self.prod.items() if k not in ("app", "env", "mounts")}
        pilot = {k: v for k, v in self.pilot.items() if k not in ("app", "env", "mounts")}
        self.assertEqual(prod, pilot)
        shared = {k: v for k, v in self.pilot["env"].items() if k not in OWN}
        self.assertEqual({k: v for k, v in self.prod["env"].items() if k not in OWN}, shared)
        mounts = {k: v for k, v in self.pilot["mounts"].items() if k != "source"}
        self.assertEqual({k: v for k, v in self.prod["mounts"].items() if k != "source"}, mounts)


class ImageSignsTheKitTests(unittest.TestCase):
    # Production's devices need /agent/kit.json signed with KRNL OS's key (docs/fly.md). The image signs
    # it after the UI build, with the key as a BuildKit secret, only when asked: KRNL_SIGN_KIT is in the
    # step's cache key, so a signed build never reuses an unsigned build's layer.
    def test_the_image_signs_the_kit_it_built_only_when_asked(self):
        text = (ROOT / "krnl/Dockerfile.serve").read_text()
        build = text.index("RUN npm run build:desktop")
        sign = text.index("RUN --mount=type=secret,id=ATLAS_KIT_SIGNING_KEY")
        self.assertLess(build, sign, "the kit is signed after the build that makes it")
        self.assertLess(text.index("ARG KRNL_SIGN_KIT=0"), sign)
        step = text[sign : text.index("\n\n", sign)]
        self.assertIn('if [ "$KRNL_SIGN_KIT" = 1 ]', step)
        self.assertIn(
            "node scripts/kit-sign.mjs --dir dist-desktop/agent --key-file /run/secrets/ATLAS_KIT_SIGNING_KEY", step
        )
        self.assertNotIn("--rotate", step)
        self.assertLess(sign, text.index("FROM rust:"), "in the UI stage, before /srv/ui is copied from it")


class ImagesCarryWhatTheCoreReadsTests(unittest.TestCase):
    # The core compiles in a few files from hub/, and an image is built from a part of the repository. The server's
    # image is built only for a release, so without this a file it is not given would first be missed then.
    IMAGES = {"krnl/Dockerfile.serve": ["krnl-api"], "krnl/Dockerfile.cloud": ["krnl-api", "krnl-cloud"]}

    def compiled_in(self, crate):
        for source in (ROOT / "krnl/crates" / crate / "src").rglob("*.rs"):
            if any("tests" in part for part in source.relative_to(ROOT).parts):
                continue
            # Tests stand at the end of a file, and are not in an image.
            code = re.split(r"#\[cfg\(test\)\]\s*mod \w+ \{|#\[(?:tokio::)?test\]", source.read_text())[0]
            for name in re.findall(r'include_(?:str|bytes)!\(\s*"([^"]+)"', code):
                file = (source.parent / name).resolve().relative_to(ROOT)
                if file.parts[0] != "krnl":
                    yield file

    def copied(self, image):
        core = (ROOT / image).read_text().split("FROM rust:")[1].split("\nFROM ")[0]
        return [name for line in re.findall(r"^COPY (?!--from)(.+)$", core, re.M) for name in line.split()[:-1]]

    def ignored(self, image, file):
        """Whether Docker leaves a file out: the last rule that names it, or a folder it is in, decides."""
        out = False
        for rule in (ROOT / f"{image}.dockerignore").read_text().splitlines():
            if not rule or rule.startswith("#"):
                continue
            pattern = rule.removeprefix("!")
            anywhere = pattern.removeprefix("**/")
            for part in [file, *file.parents][:-1]:
                if fnmatch(str(part), pattern) or (anywhere != pattern and fnmatch(part.name, anywhere)):
                    out = not rule.startswith("!")
        return out

    def test_each_image_is_given_every_file_the_core_compiles_in(self):
        for image, crates in self.IMAGES.items():
            files = {file for crate in crates for file in self.compiled_in(crate)}
            self.assertIn(Path("hub/src/pages/localProfileConfirm.txt"), files, "the files are still found")
            for file in sorted(files):
                with self.subTest(image=image, file=str(file)):
                    self.assertTrue(any(fnmatch(str(file), name) for name in self.copied(image)), "no COPY brings it")
                    self.assertFalse(self.ignored(image, file), "the .dockerignore leaves it out")


if __name__ == "__main__":
    unittest.main()
