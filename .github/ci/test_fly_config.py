"""fly.prod.toml, the config os.krnl.studio runs on after the cutover (docs/cutover.md).

It must serve production's hosts with WorkOS sign-in and remote MCP at the public origin, keep away
from the pilot's volume and app, and otherwise match the pilot's fly.toml, whose settings were
checked on Fly. A change to one that is not made to the other fails here.
"""

import re
import tomllib
import unittest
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
}


def load(name):
    with open(ROOT / name, "rb") as file:
        return tomllib.load(file)


class ProductionFlyConfigTests(unittest.TestCase):
    def setUp(self):
        self.prod = load("fly.prod.toml")
        self.pilot = load("fly.toml")

    def test_it_serves_production_s_hosts_at_its_origin(self):
        env = self.prod["env"]
        self.assertEqual(env["KRNL_PUBLIC_ORIGIN"], ORIGIN)
        self.assertEqual(env["KRNL_ALLOWED_HOSTS"].split(","), HOSTS)
        self.assertEqual(env["ATLAS_PUBLIC_URL"], ORIGIN, "remote MCP would answer 503 or name another host")
        self.assertEqual(env["KRNL_AUTH_MODE"], "workos")

    def test_it_names_no_app_and_no_volume_of_the_pilot(self):
        # D6 decides the app, so the file names none that exists and every command passes -a.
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


def stages(text):
    """Each build stage of a Dockerfile, by its name, with its instructions and no comments."""
    return {name: body for name, (_, body) in stage_bases(text).items()}


def stage_bases(text):
    """Each build stage of a Dockerfile, by its name: the image it starts from, and its instructions."""
    found = {}
    for block in text.split("\nFROM ")[1:]:
        header, _, body = block.partition("\n")
        lines = [line for line in body.splitlines() if not line.lstrip().startswith("#")]
        base, _, name = header.partition(" AS ")
        found[name.strip()] = (base.strip(), "\n".join(lines) + "\n")
    return found


class ImageSignsTheKitTests(unittest.TestCase):
    # Production's devices need /agent/kit.json signed with KRNL OS's key (docs/cutover.md). The image signs
    # it with the key as a BuildKit secret, only when asked: KRNL_SIGN_KIT is in the step's cache key, so a
    # signed build never reuses an unsigned build's layer.
    def setUp(self):
        self.text = (ROOT / "krnl/Dockerfile.serve").read_text()
        self.stages = stages(self.text)

    def test_the_image_signs_the_kit_only_when_asked(self):
        kit = self.stages["kit"]
        sign = kit.index("RUN --mount=type=secret,id=ATLAS_KIT_SIGNING_KEY")
        self.assertLess(kit.index("ARG KRNL_SIGN_KIT=0"), sign)
        # The secret is not in the cache key, so the commit is: each commit's signed build runs the signer.
        self.assertLess(kit.index('ARG KRNL_BUILD_COMMIT=""'), sign)
        step = kit[sign:]
        self.assertIn('if [ "$KRNL_SIGN_KIT" = 1 ]', step)
        self.assertIn("node scripts/kit-sign.mjs --dir public/agent --key-file /run/secrets/ATLAS_KIT_SIGNING_KEY", step)
        self.assertNotIn("--rotate", step)
        # A kit.json from an earlier deploy in the checkout is removed before anything is signed.
        self.assertLess(step.index("rm -f public/agent/kit.json public/agent/kit.sig"), step.index("kit-sign.mjs"))

    def test_the_key_meets_no_package_s_code(self):
        # Only the stage that signs mounts the key, and it installs and runs no package.
        with_key = [name for name, body in self.stages.items() if "ATLAS_KIT_SIGNING_KEY" in body]
        self.assertEqual(with_key, ["kit"])
        kit = self.stages["kit"]
        for word in ("npm ", "npx ", "yarn", "pnpm", "corepack", "COPY --from", "from=", "apt-get", "curl", "wget",
                     "ADD ", "type=cache", "type=bind"):
            self.assertNotIn(word, kit)
        # One step runs anything: the one that signs.
        self.assertEqual([line.split()[0] for line in kit.splitlines() if line.startswith("RUN")], ["RUN"])
        # It starts from the plain Node image, never from a stage that installed packages.
        bases = stage_bases(self.text)
        self.assertEqual(bases["kit"][0], bases["ui"][0])
        self.assertTrue(bases["kit"][0].startswith("node:"), bases["kit"][0])
        copies = [line.split()[1] for line in kit.splitlines() if line.startswith("COPY ")]
        self.assertEqual(copies, ["hub/scripts/kit-sign.mjs", "hub/public/agent/"])
        self.assertNotIn("ATLAS_KIT_SIGNING_KEY", self.stages["ui"])

    def test_the_image_serves_the_kit_the_kit_stage_made(self):
        self.assertIn("RUN npm run build:desktop && rm -rf dist-desktop/agent", self.stages["ui"])
        serve = self.stages["serve"]
        self.assertLess(serve.index("COPY --from=ui /src/hub/dist-desktop /srv/ui\n"),
                        serve.index("COPY --from=kit /src/hub/public/agent /srv/ui/agent\n"))

    def test_the_signer_needs_nothing_but_node(self):
        signer = (ROOT / "hub/scripts/kit-sign.mjs").read_text()
        imports = re.findall(r"^import .* from '([^']+)';", signer, re.MULTILINE)
        self.assertTrue(imports)
        self.assertTrue(all(name.startswith("node:") for name in imports), imports)
        # Every import is one of those: none in double quotes, none loaded at run time.
        self.assertEqual(len(re.findall(r"^import ", signer, re.MULTILINE)), len(imports))
        for word in ("import(", "import (", "require(", "createRequire"):
            self.assertNotIn(word, signer)
        self.assertNotRegex(signer, r"(?m)^export .* from ")
        self.assertIn("new URL('../public/agent/kit-files.json', import.meta.url)", signer)


if __name__ == "__main__":
    unittest.main()
