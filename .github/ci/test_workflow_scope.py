import json
import re
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml


WORKFLOWS = Path(__file__).resolve().parents[1] / "workflows"
DESKTOP = "krnl-release"
RUNNER = "krnld-release"
HUB = "hub-ci"
SMOKE = "krnl-smoke"
CORE_WORKFLOWS = {"krnl-ci", SMOKE}
SCOPED = [HUB, *sorted(CORE_WORKFLOWS), DESKTOP, RUNNER]
WILDCARDS = {"**/": r"(?:.*/)?", "**": r".*", "*": r"[^/]*"}
# Self-hosted jobs skip pull requests from forks (check-runner-cost.py).
SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
PR_ONLY = f"github.event_name == 'pull_request' && {SAME_REPO}"


def guarded(condition):
    return f"(github.event_name != 'pull_request' || {SAME_REPO}) && ({condition})"


def read_workflow(name):
    return yaml.load((WORKFLOWS / f"{name}.yml").read_text(), Loader=yaml.BaseLoader)


def matches_paths(path, patterns):
    # These filters use literals, * and **. GitHub applies the patterns in order.
    included = False
    for pattern in patterns:
        negative = pattern.startswith("!")
        parts = re.split(r"(\*\*/|\*\*|\*)", pattern.lstrip("!"))
        regex = "".join(WILDCARDS.get(part, re.escape(part)) for part in parts)
        if re.fullmatch(regex, path):
            included = not negative
    return included


class ReleaseWorkflowScopeTests(unittest.TestCase):
    def test_desktop_ui_build_uses_the_2204_guest(self):
        jobs = read_workflow(DESKTOP)["jobs"]
        for name in ("ui", "ui-pr"):
            self.assertEqual(jobs[name]["runs-on"], ["self-hosted", "linux", "x64", "krnl-2204"], name)

    def test_desktop_prs_build_updater_fixtures_without_packaging_the_release(self):
        workflow = read_workflow(DESKTOP)
        paths = workflow["on"]["pull_request"]["paths"]
        for path in (
            "krnl/crates/krnl-desktop/src/update.rs",
            "krnl/crates/krnl-desktop/tauri.conf.json",
            "krnl/tools/update-test.sh",
            "krnl/Cargo.lock",
        ):
            with self.subTest(path=path):
                self.assertTrue(matches_paths(path, paths))
        jobs = workflow["jobs"]
        linux_steps = jobs["linux"]["steps"]
        release_only = "github.event_name != 'pull_request'"
        for name in ("Build the .deb and the AppImage", "Check the Linux deletion policy payloads"):
            step = next(step for step in linux_steps if step.get("name") == name)
            self.assertEqual(step["if"], release_only)
        self.assertEqual(jobs["open-linux"]["if"], release_only)
        fixtures = next(step for step in linux_steps if step.get("name") == "Build the update test's two versions")
        self.assertNotIn("if", fixtures)
        self.assertIn("tools/update-test.sh build", fixtures["run"])
        self.assertEqual(jobs["linux-pr"]["steps"], linux_steps)
        self.assertEqual(jobs["linux-pr"]["needs"], "ui-pr")
        for job in ("ui-pr", "linux-pr", "update-linux-pr"):
            self.assertEqual(jobs[job]["if"], PR_ONLY)
            self.assertNotIn("permissions", jobs[job])
        self.assertEqual(jobs["update-linux-pr"]["needs"], "linux-pr")
        self.assertEqual(jobs["update-linux-pr"]["steps"], jobs["update-linux"]["steps"])
        self.assertNotEqual(jobs["update-linux-pr"]["name"], jobs["update-linux"]["name"])

    def test_desktop_pr_update_installs_zstd_before_restoring_fixture(self):
        job = read_workflow(DESKTOP)["jobs"]["update-linux-pr"]
        self.assertEqual(job["runs-on"], ["self-hosted", "linux", "x64", "krnl-2404"])
        steps = job["steps"]
        restore = next(step for step in steps if step.get("uses", "").startswith("actions/cache/restore@"))
        setup = "\n".join(step.get("run", "") for step in steps[:steps.index(restore)])
        self.assertRegex(setup, r"apt-get install[^\n]*\bzstd\b")

    def test_desktop_tag_chain_has_no_pr_only_ancestor(self):
        jobs = read_workflow(DESKTOP)["jobs"]
        for gate in ("sign", "publish"):
            self.assertIn("update-linux", jobs[gate]["needs"])
        for gate in ("sign", "publish", "update-live-linux"):
            # They may run with a need skipped, but only by naming every need that must pass
            # (DesktopReleaseOrderTests).
            self.assertNotRegex(jobs[gate]["if"], r"(always|failure)\(")

        seen = set()
        pending = ["update-live-linux", "publish", "sign", "clean-staging"]
        while pending:
            name = pending.pop()
            if name in seen:
                continue
            seen.add(name)
            job = jobs[name]
            with self.subTest(job=name):
                self.assertNotIn("github.event_name == 'pull_request'", job.get("if", ""))
            needs = job.get("needs", [])
            pending.extend([needs] if isinstance(needs, str) else needs)

    def test_desktop_release_builds_the_mac_fixtures_used_by_the_runbook(self):
        jobs = read_workflow(DESKTOP)["jobs"]
        uploads = {step.get("with", {}).get("name"): step for step in jobs["mac"]["steps"]}
        self.assertNotIn("if", uploads["update-test-mac"])
        self.assertEqual(uploads["update-live-mac"]["if"], "github.event_name == 'workflow_dispatch'")

    def test_desktop_tag_checks_apple_team_before_notarising(self):
        steps = read_workflow(DESKTOP)["jobs"]["apple"]["steps"]
        sign = next(step for step in steps if step.get("name") == "Sign the app, notarise it and staple the ticket to it")
        self.assertEqual(sign["env"]["EXPECTED_TEAM"], "${{ secrets.APPLE_TEAM_ID }}")
        self.assertEqual(sign["env"]["RELEASE"], "${{ github.event_name == 'push' }}")
        self.assertLess(sign["run"].index("TeamIdentifier="), sign["run"].index('notarise "$RUNNER_TEMP/app.zip"'))
        self.assertIn('[ "$team" = "$EXPECTED_TEAM" ]', sign["run"])

    def test_release_staging_cleanup_waits_for_successful_consumers(self):
        for workflow, consumer in ((DESKTOP, "update-live-linux"), (RUNNER, "publish")):
            with self.subTest(workflow=workflow):
                cleanup = read_workflow(workflow)["jobs"]["clean-staging"]
                self.assertEqual(cleanup["needs"], consumer)
                self.assertNotRegex(cleanup["if"], r"(always|failure)\(")
                if "cancelled(" in cleanup["if"]:
                    self.assertIn(f"needs.{consumer}.result == 'success'", cleanup["if"])
                self.assertEqual(cleanup["permissions"]["packages"], "write")

    def test_krnld_release_keeps_each_ubuntu_and_architecture_check(self):
        workflow = read_workflow(RUNNER)
        jobs = workflow["jobs"]
        for job in ("build", "check"):
            with self.subTest(job=job):
                self.assertIn("github.event_name == 'workflow_dispatch'", jobs[job]["if"])
                self.assertIn("startsWith(github.ref, 'refs/tags/krnld-v')", jobs[job]["if"])
                self.assertNotIn("pull_request", jobs[job]["if"])
        # It runs for pull requests too, except a fork's.
        self.assertEqual(jobs["release-files"]["if"], guarded("!github.event.deleted"))
        self.assertIn("check", jobs["publish"]["needs"])
        matrix = jobs["check"]["strategy"]["matrix"]["include"]
        x86 = "x86_64-unknown-linux-gnu"
        arm = "aarch64-unknown-linux-gnu"
        self.assertEqual(len(matrix), 3)
        self.assertEqual(
            {row["runner"]: set(row["targets"].split()) for row in matrix},
            {"krnl-2204": {x86, arm}, "krnl-2404": {x86, arm}, "krnl-2604": {x86}},
        )

    def test_releases_transfer_files_without_actions_artifacts(self):
        for name in (DESKTOP, RUNNER):
            jobs = read_workflow(name)["jobs"]
            for job in jobs.values():
                for step in job["steps"]:
                    uses = step.get("uses", "")
                    self.assertFalse(uses.startswith(("actions/upload-artifact@", "actions/download-artifact@")))
                    if uses == "./.github/actions/release-transfer" and "digest" in step["with"]:
                        self.assertIn(".outputs.", step["with"]["digest"] + str(job.get("env", {})))

    def test_desktop_opens_both_linux_formats_on_every_supported_ubuntu(self):
        matrix = read_workflow(DESKTOP)["jobs"]["open-linux"]["strategy"]["matrix"]["include"]
        self.assertEqual(
            {(row["package"], row["runner"]) for row in matrix},
            {(package, runner) for package in ("deb", "appimage") for runner in ("krnl-2204", "krnl-2404", "krnl-2604")},
        )


class WorkflowScopeTests(unittest.TestCase):
    def test_pr_paths(self):
        filters = {name: read_workflow(name)["on"]["pull_request"]["paths"] for name in SCOPED}
        for path, expected in {
            "hub/src/app/App.tsx": {HUB, SMOKE},
            "hub/desktop/authkit.tsx": {HUB, SMOKE},
            "hub/shared/legal.ts": {HUB, SMOKE},
            "hub/public/theme-init.js": {HUB, SMOKE},
            "hub/convex/_generated/api.js": {HUB, SMOKE},
            "hub/convex/schema.ts": {HUB},
            "hub/vite.desktop.config.ts": {HUB, DESKTOP, SMOKE},
            "hub/vite.config.ts": {HUB, SMOKE},
            "hub/server/devmodeBundle.ts": {HUB, SMOKE},
            "hub/index.html": {HUB, SMOKE},
            "hub/package-lock.json": {HUB, SMOKE},
            "hub/tsconfig.app.json": {HUB, SMOKE},
            "hub/src/pages/legal/privacy.md": {HUB, SMOKE},
            "krnl/crates/krnl-mcp/src/tools.json": CORE_WORKFLOWS,
            "krnl/crates/krnl-desktop/tauri.conf.json": CORE_WORKFLOWS | {DESKTOP},
            "krnl/crates/krnl-desktop/src/main.rs": CORE_WORKFLOWS | {DESKTOP},
            "krnl/crates/krnl-desktop/src/remote_homes/tests.rs": CORE_WORKFLOWS,
            "krnl/crates/krnld/src/main.rs": CORE_WORKFLOWS | {RUNNER},
            "krnl/crates/krnld/tests/update.rs": CORE_WORKFLOWS,
            "krnl/tools/update-test.sh": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/verify-linux-deletion-packages.sh": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/smoke.mjs": CORE_WORKFLOWS | {DESKTOP},
            "krnl/tools/release-files-test.sh": CORE_WORKFLOWS | {RUNNER},
            "krnl/Cargo.lock": CORE_WORKFLOWS | {DESKTOP, RUNNER},
            "docs/release-notes/0.1.0.md": set(),
            "docs/self-hosting.md": {HUB},
            "SECURITY.md": {HUB},
            "hub/AGENTS.md": set(),
            "krnl/README.md": set(),
            ".github/workflows/krnl-release.yml": {DESKTOP},
            ".github/workflows/krnld-release.yml": {RUNNER},
            ".github/actions/release-transfer/transfer.sh": {DESKTOP, RUNNER},
        }.items():
            with self.subTest(path=path):
                triggered = {name for name, patterns in filters.items() if matches_paths(path, patterns)}
                self.assertEqual(triggered, expected)

    def test_concurrency_keeps_latest_pending_main_push(self):
        for name in sorted(CORE_WORKFLOWS):
            with self.subTest(workflow=name):
                workflow = read_workflow(name)
                self.assertEqual(workflow["on"]["push"]["branches"], ["main"])
                self.assertTrue(workflow["concurrency"]["group"].startswith(
                    "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && "
                    f"'{name}-main' || "
                ))

    def test_concurrency_keeps_pr_groups_and_run_id_fallback(self):
        for name in [*SCOPED, "side-by-side", "repo-policy"]:
            with self.subTest(workflow=name):
                workflow = read_workflow(name)
                concurrency = workflow["concurrency"]
                self.assertIn("github.event.pull_request.number", concurrency["group"])
                if workflow["on"].keys() != {"pull_request"}:
                    self.assertIn("|| github.run_id", concurrency["group"])
                    self.assertEqual(
                        concurrency["cancel-in-progress"],
                        "${{ github.event_name == 'pull_request' }}",
                    )

    def test_desktop_restores_native_build_outputs(self):
        steps = read_workflow("krnl-ci")["jobs"]["desktop"]["steps"]
        [cache] = [step for step in steps if step.get("uses", "").startswith("Swatinem/rust-cache@")]
        self.assertEqual(cache["with"]["workspaces"], "krnl")
        self.assertEqual(cache["with"]["save-if"], "${{ github.ref == 'refs/heads/main' }}")
        for command in ("clippy", "test"):
            build = next(step for step in steps if step.get("run", "").startswith(f"cargo {command} "))
            self.assertLess(steps.index(cache), steps.index(build))

    def test_parked_crates_have_their_own_suite(self):
        workflow = read_workflow("krnl-ci")
        jobs = workflow["jobs"]
        self.assertIn("schedule", workflow["on"])
        self.assertIn("github.event_name == 'schedule'", jobs["sync-tests"]["if"])
        self.assertIn("needs.core-checks.outputs.sync == 'true'", jobs["sync-tests"]["if"])
        self.assertEqual(jobs["sync-tests"]["runs-on"], "ubuntu-24.04")
        self.assertEqual(jobs["core-tests"]["runs-on"], "ubuntu-24.04")
        for job in ("core-checks", "core-tests"):
            self.assertIn("github.event_name != 'schedule'", jobs[job]["if"])
            command = next(step["run"] for step in jobs[job]["steps"] if "--workspace" in step.get("run", ""))
            for crate in ("krnl-sync", "krnl-identity"):
                self.assertIn(f"--exclude {crate}", command)
        for command in ("clippy", "test"):
            self.assertTrue(any(
                f"cargo {command} -p krnl-identity -p krnl-sync --features krnl-identity/testkit" in step.get("run", "")
                for step in jobs["sync-tests"]["steps"]
            ))

    def test_core_change_detector_covers_parked_crates_and_dependencies(self):
        workflow = read_workflow("krnl-ci")
        detect = next(step["run"] for step in workflow["jobs"]["core-checks"]["steps"] if step.get("id") == "scope")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                subprocess.run([
                    "git", "-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
                    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args,
                ], cwd=root, check=True)

            git("init", "-q", "--template=")
            git("commit", "-qm", "Base", "--allow-empty")
            for path, needs_sync in {
                "krnl/crates/krnl-sync/src/lib.rs": True,
                "krnl/crates/krnl-identity/src/lib.rs": True,
                "krnl/crates/krnl-core/src/lib.rs": True,
                "krnl/crates/krnl-store/src/lib.rs": True,
                "krnl/Cargo.toml": True,
                "krnl/Cargo.lock": True,
                "krnl/.cargo/config.toml": True,
                "krnl/rust-toolchain.toml": True,
                "krnl/crates/krnl-api/src/lib.rs": False,
            }.items():
                with self.subTest(path=path):
                    self.assertTrue(matches_paths(path, workflow["on"]["pull_request"]["paths"]))
                    file = root / path
                    file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_text("fixture\n")
                    git("add", "--", path)
                    git("commit", "-qm", "Change one file")
                    output = root / "output"
                    output.write_text("")
                    subprocess.run(
                        ["bash", "-eo", "pipefail", "-c", detect],
                        cwd=root, env={"GITHUB_OUTPUT": str(output)}, check=True,
                    )
                    self.assertEqual(output.read_text(), "sync=true\n" if needs_sync else "")

    def test_hub_app_and_legacy_use_their_own_runners(self):
        jobs = read_workflow(HUB)["jobs"]
        self.assertEqual(jobs["changes"]["runs-on"], "ubuntu-24.04")
        for suite in ("app", "legacy"):
            with self.subTest(suite=suite):
                job = jobs[f"test-{suite}"]
                self.assertEqual(job["runs-on"], "ubuntu-24.04")
                self.assertEqual(job["if"], f"needs.changes.outputs.{suite} == 'true'")
                commands = [step.get("run", "") for step in job["steps"]]
                self.assertTrue(any(f"--project={suite}" in command for command in commands))
                tests = next(i for i, command in enumerate(commands) if f"--project={suite}" in command)
                postgres = [i for i, command in enumerate(commands) if "postgres.sh start" in command]
                self.assertEqual(len(postgres), 1)
                # The app's unit tests run before any database exists, so none can come to need one.
                # Only the screen tests after them use the Postgres this job starts.
                if suite == "app":
                    self.assertGreater(postgres[0], tests)
                else:
                    self.assertLess(postgres[0], tests)
        self.assertEqual(jobs["test-legacy"]["strategy"]["matrix"]["shard"], ["1", "2"])

    def test_hub_screen_tests_ride_on_the_app_job(self):
        # The screen tests add no runner start: they run in test-app, after its unit tests, and stop
        # their Postgres whatever happens.
        jobs = read_workflow(HUB)["jobs"]
        self.assertFalse(any("test:screens" in step.get("run", "") for name, job in jobs.items() if name != "test-app" for step in job.get("steps", [])))
        steps = jobs["test-app"]["steps"]
        commands = [step.get("run", "") for step in steps]
        units = next(i for i, command in enumerate(commands) if "--project=app" in command)
        screens = next(i for i, command in enumerate(commands) if "npm run test:screens" in command)
        stop = next(i for i, command in enumerate(commands) if "postgres.sh stop" in command)
        self.assertLess(units, screens)
        self.assertLess(screens, stop)
        self.assertTrue(steps[stop]["if"].startswith("always()"))
        self.assertIn("--only-shell chromium", "".join(commands))

    def test_hub_app_tests_cannot_skip_the_scope_tests(self):
        job = read_workflow(HUB)["jobs"]["test-app"]
        self.assertEqual(job["env"]["ATLAS_REQUIRE_SCOPES"], "1")
        steps = job["steps"]
        setup = next(i for i, step in enumerate(steps) if "user-scopes.sh" in step.get("run", ""))
        tests = next(i for i, step in enumerate(steps) if "--project=app" in step.get("run", ""))
        self.assertLess(setup, tests)

    def test_smoke_keychain_fallback_runs_where_systemd_is_new_enough(self):
        jobs = read_workflow(SMOKE)["jobs"]
        self.assertEqual(jobs["linux"]["runs-on"], "ubuntu-24.04")
        keychain = jobs["linux-keychain"]
        # systemd-creds --user needs systemd 256: the 26.04 guest, never GitHub's 24.04.
        self.assertEqual(keychain["runs-on"], ["self-hosted", "linux", "x64", "krnl-2604"])
        self.assertEqual(keychain["needs"], "linux")
        # The same runs as the Linux smoke, less a fork's pull request, which never reaches the guest.
        self.assertEqual(keychain["if"], guarded(jobs["linux"]["if"]))
        commands = [step.get("run", "") for step in keychain["steps"]]
        self.assertIn("cargo test -p krnl-keys --locked -- --ignored", commands)
        self.assertTrue(any("--no-keyring" in command for command in commands))
        self.assertFalse(any("--no-keyring" in step.get("run", "") or "--ignored" in step.get("run", "")
                             for step in jobs["linux"]["steps"]))

    def test_side_by_side_scope_covers_both_backends_and_parity_gate(self):
        workflow = read_workflow("side-by-side")
        self.assertIn("schedule", workflow["on"])
        self.assertIn("workflow_dispatch", workflow["on"])
        paths = workflow["on"]["pull_request"]["paths"]
        for path in (
            "krnl/crates/krnl-api/src/lib.rs",
            "krnl/crates/krnl-store/src/lib.rs",
            "krnl/crates/krnl-import/src/lib.rs",
            "krnl/Cargo.lock",
            "krnl/tools/side-by-side/gate/known.json",
            "hub/convex/issues.ts",
            "hub/server/handler.ts",
            "hub/shared/databaseFormHtml.ts",
            "hub/src/pages/legal/privacy.md",
            "hub/vite.verify.config.ts",
            "packages/devmode/src/pass.ts",
            ".claude/skills/verify/atlas-verify.mjs",
            ".github/ci/postgres.sh",
        ):
            with self.subTest(path=path):
                self.assertTrue(matches_paths(path, paths))
        for path in ("README.md", "krnl/crates/krnl-desktop/src/main.rs", "hub/convex/issues.test.ts"):
            with self.subTest(path=path):
                self.assertFalse(matches_paths(path, paths))

    def test_side_by_side_only_repeats_the_snapshot_test_with_the_health_request(self):
        ci = WORKFLOWS.parent / "ci"
        selector = runpy.run_path(str(ci / "side-by-side-tests.py"))
        chosen = selector["chosen"]
        health = selector["SNAPSHOT_HEALTH_TEST"]
        sibling = "snapshot::tests::a_fenced_core_reads_no_body_from_a_caller_who_is_not_signed_in"
        source = WORKFLOWS.parents[1] / "krnl/crates/krnl-api/src/snapshot/tests.rs"
        with tempfile.TemporaryDirectory() as directory:
            crate = Path(directory)
            chosen.__globals__["CRATE"] = crate
            fixture = crate / "snapshot/tests.rs"
            fixture.parent.mkdir()
            fixture.write_text(source.read_text())
            self.assertEqual(chosen([health, sibling]), [health])
            with fixture.open("a") as file:
                file.write("\n// Also uses x-krnl-person\n")
            self.assertEqual(chosen([health, sibling]), [health, sibling])

    def test_libraries_with_doctests_leave_rustdoc_enabled(self):
        crates = WORKFLOWS.parents[1] / "krnl/crates"
        example = re.compile(r"^\s*(?://[/!](?:\s*(?:```|~~~)| {5}\S)|/[*!][*!]|#\s*!?\[\s*doc\s*=)", re.M)
        for manifest in crates.glob("*/Cargo.toml"):
            if not re.search(r"(?m)^doctest\s*=\s*false\b", manifest.read_text()):
                continue
            src = manifest.parent / "src"
            for source in src.rglob("*.rs"):
                if source == src / "main.rs" or source.is_relative_to(src / "bin"):
                    continue
                self.assertIsNone(example.search(source.read_text()), f"Check doctest = false in {manifest}: {source}")


class CloudImageWorkflowTests(unittest.TestCase):
    NAME = "krnl-cloud-image"

    def test_builds_the_control_plane_image_but_never_pushes_or_deploys(self):
        text = (WORKFLOWS / f"{self.NAME}.yml").read_text()
        workflow = read_workflow(self.NAME)
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        self.assertNotIn("secrets.", text)
        commands = "\n".join(step.get("run", "") for job in workflow["jobs"].values() for step in job["steps"])
        self.assertIn("--file krnl/Dockerfile.cloud", commands)
        self.assertIn("--load", commands)
        deploy = re.compile(r"--push\b|\bdocker\s+(push|login)\b|\b(fly|flyctl)\s+(deploy|secrets|apps|machines?|volumes|certs|auth|ips)\b")
        self.assertIsNone(deploy.search(commands))
        for step in (step for job in workflow["jobs"].values() for step in job["steps"]):
            self.assertNotIn("superfly", step.get("uses", ""))

    def test_pr_paths(self):
        patterns = read_workflow(self.NAME)["on"]["pull_request"]["paths"]
        for path, expected in {
            "krnl/crates/krnl-cloud/src/health.rs": True,
            "krnl/Dockerfile.cloud": True,
            "krnl/Dockerfile.cloud.dockerignore": True,
            "fly.cloud.toml": True,
            "krnl/tools/cloud-smoke.mjs": True,
            "krnl/Cargo.lock": False,
            "krnl/rust-toolchain.toml": False,
            "fly.toml": False,
            "krnl/Dockerfile.serve": False,
            "hub/src/app/App.tsx": False,
            "docs/cloud-deploy.md": False,
        }.items():
            with self.subTest(path=path):
                self.assertEqual(matches_paths(path, patterns), expected)

    def test_main_rebuilds_after_a_dependency_or_toolchain_bump(self):
        patterns = read_workflow(self.NAME)["on"]["push"]["paths"]
        for path in ("krnl/Cargo.lock", "krnl/rust-toolchain.toml", "krnl/crates/krnl-cloud/src/lib.rs"):
            with self.subTest(path=path):
                self.assertTrue(matches_paths(path, patterns))


class CloudCorePublishWorkflowTests(unittest.TestCase):
    NAME = "krnl-cloud-core-publish"

    def setUp(self):
        self.text = (WORKFLOWS / f"{self.NAME}.yml").read_text()
        self.workflow = read_workflow(self.NAME)
        self.job = self.workflow["jobs"]["publish"]
        self.steps = self.job["steps"]

    def test_runs_only_by_hand_from_main(self):
        self.assertEqual(self.workflow["on"], {"workflow_dispatch": ""})
        self.assertEqual(self.job["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(self.workflow["concurrency"]["cancel-in-progress"], "false")

    def test_pushes_the_core_image_to_fly_and_deploys_nothing(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertNotIn("permissions", self.job)
        self.assertEqual(self.job["runs-on"], ["self-hosted", "linux", "x64", "krnl-2604"])
        self.assertEqual(self.job["environment"], "krnl-cloud-core")
        self.assertEqual(self.job["env"]["REPOSITORY"], "registry.fly.io/krnl-cloud-core")
        commands = "\n".join(step.get("run", "") for step in self.steps)
        self.assertIn("--file krnl/Dockerfile.serve", commands)
        self.assertIn("--push", commands)
        self.assertNotIn("Dockerfile.cloud", commands)
        deploy = re.compile(r"(^|[\s;&|(])(fly|flyctl)\s|\bdocker\s+(run|push)\b|\b(curl|wget)\b", re.MULTILINE)
        self.assertIsNone(deploy.search(commands))
        for step in self.steps:
            self.assertNotIn("superfly", step.get("uses", ""))

    def test_the_token_reaches_only_the_check_and_the_push(self):
        self.assertEqual(re.findall(r"secrets\.[A-Z_]+", self.text), ["secrets.FLY_API_TOKEN"] * 2)
        with_token = [step["name"] for step in self.steps if "FLY_API_TOKEN" in step.get("env", {})]
        self.assertEqual(with_token, ["Check the token is set", "Build the image and push it"])
        # A job that holds the token runs only actions pinned to a commit, never a tag that can move.
        for step in self.steps:
            if "uses" in step:
                self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")
        checkout_index = next(i for i, step in enumerate(self.steps) if step.get("uses", "").startswith("actions/checkout@"))
        self.assertLess(
            [step.get("name") for step in self.steps].index("Check the token is set"),
            checkout_index,
        )
        self.assertEqual(self.steps[checkout_index]["with"]["persist-credentials"], "false")
        push = next(step for step in self.steps if step.get("name") == "Build the image and push it")["run"]
        self.assertIn("--password-stdin", push)
        self.assertNotRegex(push, r"--password[ =]|-p ")
        self.assertNotRegex(push, r"echo[^\n]*FLY_API_TOKEN")
        sign_out = self.steps[-1]
        self.assertEqual(sign_out["if"], "always()")
        self.assertIn("docker logout registry.fly.io", sign_out["run"])
        self.assertIn('rm -rf "$RUNNER_TEMP/docker-config"', sign_out["run"])

    def test_records_a_checked_digest_reference(self):
        record = next(step for step in self.steps if step.get("name") == "Record the digest")["run"]
        self.assertIn('[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]', record)
        self.assertIn('reference="$REPOSITORY@$digest"', record)
        self.assertIn('imagetools inspect "$reference"', record)
        self.assertIn("KRNL_CLOUD_FLY_IMAGE_DIGEST", record)

    def test_the_digest_check_rejects_anything_but_one_sha256(self):
        record = next(step for step in self.steps if step.get("name") == "Record the digest")["run"]
        check = next(line.strip() for line in record.splitlines() if line.lstrip().startswith('[[ "$digest"'))
        good = "sha256:" + "a1" * 32
        for digest, accepted in {
            good: True,
            good + "0": False,
            "sha256:" + "A1" * 32: False,
            "sha256:" + "g1" * 32: False,
            good + "\nsha256:" + "b2" * 32: False,
            "": False,
        }.items():
            with self.subTest(digest=digest):
                result = subprocess.run(
                    ["bash", "-c", check], env={"digest": digest, "PATH": "/usr/bin:/bin"},
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode == 0, accepted, result.stderr)


# GitHub's rules for which jobs of a run start, enough to follow krnl-release.yml: a job runs when
# its `if:` holds, and an `if:` with no status function is read as `success() && (...)`, where
# success() means every job above it, however far up, succeeded. So a skipped job skips every job
# below it unless their conditions say otherwise.
TOKENS = re.compile(r"'(?:[^']|'')*'|&&|\|\||==|!=|!|[()]|,|[A-Za-z_][\w-]*(?:\.(?:\*|[\w-]+))*\s*\(?|\s+|.")
STATUS = re.compile(r"\b(success|failure|cancelled|always)\s*\(")
WINDOWS_JOBS = {"windows-gate", "windows", "windows-installer", "open-windows", "windows-result"}


def normalized(expression):
    expression = expression.strip()
    if expression.startswith("${{") and expression.endswith("}}"):
        expression = expression[3:-2]
    return " ".join(expression.split())


def needs_of(job):
    needs = job.get("needs", [])
    return [needs] if isinstance(needs, str) else list(needs)


def windows_output(ui, raw):
    """Run the workflow's shell comparison with the unmodified Actions variable."""
    step = next(step for step in ui["steps"] if step.get("id") == "windows-switch")
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / "output"
        env = {"PATH": "/usr/bin:/bin", "GITHUB_OUTPUT": str(output), "WINDOWS_RELEASE": raw}
        subprocess.run(["bash", "-e", "-c", step["run"]], env=env, check=True)
        return dict(line.split("=", 1) for line in output.read_text().splitlines())["enabled"]


def run_jobs(jobs, event, windows="", failing=(), fork=False, cancelled_at=None):
    """Each job's result in a run of these jobs: success, failure (those in `failing`) or skipped.

    With `cancelled_at`, the run is cancelled while that job runs: it ends cancelled, and every job
    decided after it sees cancelled() true and success() false, as GitHub has them."""
    pull_request = event == "pull_request"
    context = {
        "github.event_name": event,
        "github.ref": {"push": "refs/tags/app-v0.4.2", "pull_request": "refs/pull/7/merge"}.get(event, "refs/heads/main"),
        "github.event.deleted": False,
        "github.repository": "KRNL-Studio/krnl-os",
        "github.event.pull_request.head.repo.full_name":
            ("someone/krnl-os" if fork else "KRNL-Studio/krnl-os") if pull_request else "",
        "github.event.pull_request.labels.*.name": [],
        "github.event.action": "synchronize" if pull_request else "",
        "github.event.label.name": "",
        # GitHub compares strings without regard to case. The shell receives the raw value.
        "vars.KRNL_WINDOWS_RELEASE": windows.casefold(),
    }
    results, above, state = {}, {}, {"cancelled": False}

    def ancestors(name):
        if name not in above:
            above[name] = set()
            for need in needs_of(jobs[name]):
                above[name] |= {need} | ancestors(need)
        return above[name]

    def value(job, name):
        if name in ("true", "false"):
            return name == "true"
        parts = name.split(".")
        if parts[0] == "needs":
            # GitHub's needs context holds only the jobs this one lists: any other is empty, so a
            # condition on it could never hold.
            if parts[1] not in needs_of(jobs[job]):
                raise ValueError(f"{job}: reads needs.{parts[1]}, which it does not list in needs")
            if parts[2] == "result":
                return results[parts[1]]
            return context.get(name, "")
        return context[name]

    def holds(name, condition):
        expression = normalized(condition) if condition else ""
        if not STATUS.search(expression):
            expression = f"success() && ({expression})" if expression else "success()"
        functions = {
            "success": lambda: not state["cancelled"] and all(results[a] == "success" for a in ancestors(name)),
            "failure": lambda: any(results[a] == "failure" for a in ancestors(name)),
            "cancelled": lambda: state["cancelled"],
            "always": lambda: True,
            "startsWith": lambda text, start: str(text).lower().startswith(str(start).lower()),
            "contains": lambda within, item: item in within,
        }
        python = []
        for token in TOKENS.findall(expression):
            if token.isspace():
                continue
            if token.startswith("'"):
                python.append(repr(token[1:-1].replace("''", "'")))
            elif token in ("&&", "||", "!"):
                python.append({"&&": " and ", "||": " or ", "!": " not "}[token])
            elif token in ("==", "!=", "(", ")", ","):
                python.append(token)
            elif re.match(r"[A-Za-z_]", token):
                if token.rstrip().endswith("("):
                    python.append(f"F[{token.rstrip()[:-1].strip()!r}](")
                else:
                    python.append(f"V({token.strip()!r})")
            else:
                raise ValueError(f"{name}: cannot read {token!r} in {expression!r}")
        return bool(eval("".join(python), {"__builtins__": {}}, {"F": functions, "V": lambda token: value(name, token)}))

    pending = list(jobs)
    while pending:
        name = next(n for n in pending if all(need in results for need in needs_of(jobs[n])))
        pending.remove(name)
        ran = holds(name, jobs[name].get("if", ""))
        if ran and name == cancelled_at:
            results[name] = "cancelled"
            state["cancelled"] = True
        else:
            results[name] = ("failure" if name in failing else "success") if ran else "skipped"
        if name == "ui" and results[name] == "success" and "windows" in jobs[name].get("outputs", {}):
            context["needs.ui.outputs.windows"] = windows_output(jobs[name], windows).casefold()
    return results


class DesktopReleaseOrderTests(unittest.TestCase):
    """Windows never decides whether Linux and the Mac are signed and published."""

    def setUp(self):
        self.jobs = read_workflow(DESKTOP)["jobs"]
        # Every job a tag's release waits for, from clean-staging up.
        self.release, pending = set(), ["clean-staging"]
        while pending:
            name = pending.pop()
            if name not in self.release:
                self.release.add(name)
                pending.extend(needs_of(self.jobs[name]))
        self.linux_and_mac = self.release - WINDOWS_JOBS
        self.publishing = {"sign", "publish", "update-live-linux", "clean-staging"}

    def below(self, name):
        return {other for other in self.jobs if name in self.ancestors(other)}

    def ancestors(self, name):
        found, pending = set(), needs_of(self.jobs[name])
        while pending:
            need = pending.pop()
            if need not in found:
                found.add(need)
                pending.extend(needs_of(self.jobs[need]))
        return found

    def test_the_release_waits_for_every_windows_job(self):
        self.assertTrue(WINDOWS_JOBS <= self.release)
        self.assertTrue(self.publishing <= self.linux_and_mac)

    def test_a_tag_with_windows_off_signs_and_publishes_linux_and_the_mac(self):
        results = run_jobs(self.jobs, "push")
        for name in sorted(self.linux_and_mac):
            self.assertEqual(results[name], "success", name)
        for name in sorted(WINDOWS_JOBS | {"windows-pr"}):
            self.assertEqual(results[name], "skipped", name)

    def test_only_literal_lowercase_true_enables_windows(self):
        self.assertEqual(windows_output(self.jobs["ui"], "true"), "true")
        for raw in ("", "false", "TRUE", "True", " true", "true ", "true\n", "1", "yes"):
            self.assertEqual(windows_output(self.jobs["ui"], raw), "false", repr(raw))
            for event in ("push", "workflow_dispatch"):
                with self.subTest(raw=raw, event=event):
                    results = run_jobs(self.jobs, event, windows=raw)
                    for name in WINDOWS_JOBS:
                        self.assertEqual(results[name], "skipped", name)
                    self.assertEqual(results["publish"], "success" if event == "push" else "skipped")

    def test_a_tag_with_windows_on_runs_every_windows_job(self):
        results = run_jobs(self.jobs, "push", windows="true")
        for name in sorted(self.release):
            self.assertEqual(results[name], "success", name)

    def test_a_failed_windows_job_still_allows_linux_and_mac_publication(self):
        for failing in sorted(WINDOWS_JOBS):
            with self.subTest(failing=failing):
                results = run_jobs(self.jobs, "push", windows="true", failing={failing})
                for name in sorted(self.linux_and_mac):
                    self.assertEqual(results[name], "success", name)

    def test_any_other_failure_stops_signing_and_publishing(self):
        for windows in ("", "true"):
            for failing in sorted(self.linux_and_mac | {"ui"}):
                with self.subTest(windows=windows, failing=failing):
                    results = run_jobs(self.jobs, "push", windows=windows, failing={failing})
                    for name in sorted(self.below(failing) - WINDOWS_JOBS):
                        self.assertEqual(results[name], "skipped", name)
                    self.assertTrue(any(results[name] != "success" for name in self.publishing))

    def test_a_cancelled_run_never_signs_or_publishes(self):
        tried = set()
        for windows in ("", "true"):
            for cancelled_at in sorted(self.release - self.publishing):
                results = run_jobs(self.jobs, "push", windows=windows, cancelled_at=cancelled_at)
                if results[cancelled_at] != "cancelled":
                    continue  # a Windows job, with Windows off
                tried.add(cancelled_at)
                with self.subTest(windows=windows, cancelled_at=cancelled_at):
                    for name in sorted(self.publishing):
                        self.assertEqual(results[name], "skipped", name)
        self.assertEqual(tried, self.release - self.publishing)

    def test_a_rehearsal_builds_but_never_signs_or_publishes(self):
        for windows in ("", "true"):
            with self.subTest(windows=windows):
                results = run_jobs(self.jobs, "workflow_dispatch", windows=windows)
                for name in ("linux", "mac", "apple", "open-linux", "open-mac", "update-linux"):
                    self.assertEqual(results[name], "success", name)
                for name in sorted(self.publishing | {"releases-token"}):
                    self.assertEqual(results[name], "skipped", name)
                for name in sorted(WINDOWS_JOBS):
                    self.assertEqual(results[name], "success" if windows else "skipped", name)

    def test_pull_requests_run_only_their_own_jobs_and_never_a_fork_s(self):
        results = run_jobs(self.jobs, "pull_request", windows="true")
        ran = {name for name, result in results.items() if result == "success"}
        self.assertEqual(ran, {"ui-pr", "linux-pr", "update-linux-pr", "windows-pr"})
        for name in sorted(ran):
            self.assertIsNone(re.search(r"secrets\.", json.dumps(self.jobs[name])), name)
        forked = run_jobs(self.jobs, "pull_request", windows="true", fork=True)
        self.assertEqual({name for name, result in forked.items() if result == "success"}, set())

    def test_the_reader_follows_github_s_skips(self):
        # A job below a skipped job is skipped, however far down, unless its condition says otherwise.
        jobs = {
            "off": {"if": "vars.KRNL_WINDOWS_RELEASE == 'true'"},
            "after": {"needs": "off", "if": "${{ !cancelled() }}"},
            "plain": {"needs": "after"},
            "spelt": {"needs": "after", "if": "${{ !cancelled() && needs.after.result == 'success' }}"},
        }
        results = run_jobs(jobs, "push")
        self.assertEqual(results, {"off": "skipped", "after": "success", "plain": "skipped", "spelt": "success"})
        # A condition on a job it does not list reads nothing on GitHub, so the reader refuses it.
        with self.assertRaisesRegex(ValueError, "does not list"):
            run_jobs({"a": {}, "b": {}, "c": {"needs": "b", "if": "${{ needs.a.result == 'success' }}"}}, "push")
        # Once a run is cancelled, a job with no condition is skipped; one that asks for always() runs.
        jobs = {"a": {}, "b": {"needs": "a"}, "c": {"needs": "a", "if": "${{ always() }}"}, "d": {"needs": "a", "if": "${{ !cancelled() }}"}}
        self.assertEqual(run_jobs(jobs, "push", cancelled_at="a"),
                         {"a": "cancelled", "b": "skipped", "c": "success", "d": "skipped"})


class WindowsReleaseWorkflowTests(unittest.TestCase):
    SIGNING = {"windows-installer"}

    def setUp(self):
        self.jobs = read_workflow(DESKTOP)["jobs"]

    def test_every_action_the_windows_jobs_and_the_release_use_is_pinned_to_a_commit(self):
        for name in sorted(WINDOWS_JOBS | {"windows-pr", "sign", "publish"}):
            for step in self.jobs[name]["steps"]:
                uses = step.get("uses")
                if uses and not uses.startswith("./"):
                    with self.subTest(job=name, uses=uses):
                        self.assertRegex(uses, r"@[0-9a-f]{40}$")
        action = yaml.load((WORKFLOWS.parent / "actions/release-transfer/action.yml").read_text(), Loader=yaml.BaseLoader)
        for step in action["runs"]["steps"]:
            if "uses" in step:
                self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")

    def test_only_the_signing_job_has_the_signing_secrets_and_no_pull_request_starts_it(self):
        for name, job in self.jobs.items():
            text = json.dumps(job)
            with self.subTest(job=name):
                if name in self.SIGNING:
                    self.assertRegex(text, r"secrets\.WINDOWS_")
                else:
                    self.assertNotRegex(text, r"secrets\.WINDOWS_")
        job = self.jobs["windows-installer"]
        self.assertIn("github.event_name != 'pull_request'", job["if"])
        # The secrets are the environment's, which the owner limits to main and release tags.
        self.assertEqual(job["environment"], "windows-signing")
        with_secrets = [step["name"] for step in job["steps"] if re.search(r"secrets\.", json.dumps(step))]
        self.assertEqual(with_secrets, [
            "Check the Windows signing credentials",
            "Pack the installer, each program in it signed",
            "Check the installer and what it holds are signed and time-stamped",
        ])
        # Everything that runs before the key is reachable is in place first, and no cache is restored
        # into the job that can reach it.
        names = [step.get("name", step.get("uses", "")) for step in job["steps"]]
        self.assertLess(names.index("Build osslsigncode"), names.index("Check the Windows signing credentials"))
        self.assertFalse(any(step.get("uses", "").startswith("actions/cache") for step in job["steps"]))

    def test_signing_uses_the_pinned_osslsigncode_never_ubuntu_s(self):
        text = (WORKFLOWS / f"{DESKTOP}.yml").read_text()
        self.assertNotRegex(text, r"apt-get install[^\n]*\bosslsigncode\b")
        for name, before in (("windows-pr", "Test Windows signing and the release layout"),
                             ("windows-installer", "Pack the installer, each program in it signed")):
            with self.subTest(job=name):
                steps = self.jobs[name]["steps"]
                names = [step.get("name") for step in steps]
                build = names.index("Build osslsigncode")
                self.assertIn("krnl/tools/osslsigncode-install.sh", steps[build]["run"])
                self.assertIn("GITHUB_PATH", steps[build]["run"])
                self.assertLess(build, names.index(before))
        cache = next(step for step in self.jobs["windows-pr"]["steps"] if step.get("uses", "").startswith("actions/cache@"))
        self.assertIn("hashFiles('krnl/tools/osslsigncode-install.sh')", cache["with"]["key"])

    def test_the_pull_request_test_has_every_tool_its_script_needs(self):
        script = (WORKFLOWS.parents[1] / "krnl/tools/windows-release-test.sh").read_text()
        needed = re.search(r"^for cmd in ([^;]+); do$", script, re.M).group(1).split()
        # Where each comes from in windows-pr: an apt package, the node action, the pinned build, or
        # (None) Ubuntu itself.
        source = {"osslsigncode": "osslsigncode-install.sh", "softhsm2-util": "softhsm2", "makensis": "nsis",
                  "7z": "p7zip-full", "node": "actions/setup-node@", "npx": "actions/setup-node@",
                  "openssl": None, "sha256sum": None}
        job = json.dumps(self.jobs["windows-pr"])
        for command in needed:
            with self.subTest(command=command):
                self.assertIn(command, source, "say where windows-pr gets it")
                if source[command]:
                    self.assertIn(source[command], job)

    def test_the_jobs_that_hold_keys_install_with_an_npm_cache_of_their_own(self):
        # The runners' shared npm cache is written by pull request jobs.
        for name in ("sign", "windows-installer"):
            for step in self.jobs[name]["steps"]:
                for line in step.get("run", "").splitlines():
                    if re.search(r"\bnpm (install|ci)\b|\bnpx\b", line):
                        with self.subTest(job=name, line=line):
                            self.assertIn('--cache "$RUNNER_TEMP/npm-cache"', line)

    def unpack(self, marker, leave_out=None):
        """Runs the installer job's unpacking step on a stand-in installer whose app holds `marker`."""
        step = next(step for step in self.jobs["windows-installer"]["steps"] if step.get("id") == "unpacked")
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            nsis = root / "krnl/target/x86_64-pc-windows-msvc/release/bundle/nsis"
            nsis.mkdir(parents=True)
            (nsis / "KRNL OS_0.4.2_x64-setup.exe").write_text("installer")
            # Tauri's bundler puts the build in target/ back unmarked once it has packed it, so only
            # the app in the installer can show the mark.
            (root / "krnl/target/x86_64-pc-windows-msvc/release/krnl-desktop.exe").write_text("__TAURI_BUNDLE_TYPE_VAR_UNK")
            tools = root / "tools"
            tools.mkdir()
            programs = ["krnl-desktop.exe", "uninstall.exe"] + [f"$PLUGINSDIR/{name}.dll" for name in
                                                                ("nsis_tauri_utils", "nsDialogs", "NSISdl", "StartMenu", "System")]
            lines = [f"mkdir -p \"$out\"/$(dirname '{p}'); printf x > \"$out\"/'{p}'" for p in programs if p != leave_out]
            lines.append(f'printf %s {marker} > "$out/krnl-desktop.exe"' if leave_out != "krnl-desktop.exe" else ":")
            (tools / "7z").write_text("#!/bin/bash\nfor a; do case $a in -o*) out=${a#-o};; esac; done\n" + "\n".join(lines) + "\n")
            (tools / "7z").chmod(0o755)
            output = root / "output"
            output.touch()
            env = {"PATH": f"{tools}:/usr/bin:/bin", "RUNNER_TEMP": str(root / "temp"), "GITHUB_OUTPUT": str(output)}
            done = subprocess.run(["bash", "-e", "-c", step["run"]], cwd=root, env=env, capture_output=True, text=True)
            return done.returncode, done.stdout + done.stderr, output.read_text()

    def test_the_installer_job_checks_the_app_knows_how_it_was_installed(self):
        code, said, output = self.unpack("__TAURI_BUNDLE_TYPE_VAR_NSS")
        self.assertEqual(code, 0, said)
        self.assertEqual(output, "setup=krnl/target/x86_64-pc-windows-msvc/release/bundle/nsis/KRNL OS_0.4.2_x64-setup.exe\n")
        code, said, _ = self.unpack("__TAURI_BUNDLE_TYPE_VAR_UNK")
        self.assertNotEqual(code, 0)
        self.assertIn("not marked as installed by NSIS", said)
        code, said, _ = self.unpack("__TAURI_BUNDLE_TYPE_VAR_NSS", leave_out="$PLUGINSDIR/System.dll")
        self.assertNotEqual(code, 0)
        self.assertIn("the installer holds no $PLUGINSDIR/System.dll", said)

    def test_gate_hosted_jobs_and_warning_use_the_same_switch(self):
        ui = self.jobs["ui"]
        switch = next(step for step in ui["steps"] if step.get("id") == "windows-switch")
        self.assertEqual(switch["if"], "github.event_name != 'pull_request'")
        self.assertEqual(switch["env"]["WINDOWS_RELEASE"], "${{ vars.KRNL_WINDOWS_RELEASE }}")
        self.assertEqual(ui["outputs"]["windows"], "${{ steps.windows-switch.outputs.enabled }}")
        for name in ("windows-gate", "windows", "open-windows", "publish"):
            self.assertIn("ui", needs_of(self.jobs[name]), name)
        for name in ("windows-gate", "windows", "open-windows"):
            self.assertIn("needs.ui.outputs.windows == 'true'", self.jobs[name]["if"], name)
        warning = self.jobs["publish"]["steps"][-1]
        self.assertEqual(warning["env"]["WINDOWS_ON"], "${{ needs.ui.outputs.windows }}")

    def test_the_download_list_only_adds_a_line_for_a_windows_installer(self):
        step = self.jobs["publish"]["steps"][-1]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "docs/release-notes").mkdir(parents=True)
            (root / "docs/release-notes/0.4.2.md").write_text("# Test\n")
            publisher = root / "krnl/tools/release-publish.sh"
            publisher.parent.mkdir(parents=True)
            publisher.write_text('#!/bin/bash\ncat "$3"\n')
            publisher.chmod(0o755)
            for raw, packages in (("", ""), ("TRUE", ""), ("true", ""), ("true", "installer")):
                with self.subTest(raw=raw, packages=packages):
                    env = {"PATH": "/usr/bin:/bin", "RUNNER_TEMP": directory, "TAG": "app-v0.4.2",
                           "GITHUB_SHA": "a" * 40, "WINDOWS_PACKAGES": packages, "WINDOWS_ON": windows_output(self.jobs["ui"], raw)}
                    notes = subprocess.check_output(["bash", "-e", "-c", step["run"]], cwd=root, env=env, text=True)
                    self.assertEqual("::warning::" in notes, raw == "true" and not packages)
                    downloads = notes.split("## Downloads\n\n")[1].split("\n\nAn installed")[0].split("\n")
                    platforms = ["Mac", "Linux"] + (["Windows"] if packages else [])
                    self.assertEqual(len(downloads), len(platforms))
                    for line, platform in zip(downloads, platforms):
                        self.assertTrue(line.startswith(f"- **{platform}**"), line)

    def test_rehearsal_restores_windows_only_with_a_digest(self):
        runbook = (WORKFLOWS.parents[1] / "docs/release-runbook.md").read_text()
        start = runbook.index('restore_staged "$mac_signed_ref"')
        script = 'restore_staged() { echo "$2"; }\n' + runbook[start:runbook.index("```", start)]
        for ref in (None, "", "ghcr.io/example@sha256:" + "a" * 64):
            with self.subTest(ref=ref):
                env = {"PATH": "/usr/bin:/bin", "test_dir": "out", "mac_signed_ref": "mac",
                       "linux_packages_ref": "linux", "mac_update_ref": "update"}
                if ref is not None:
                    env["windows_packages_ref"] = ref
                paths = subprocess.check_output(["bash", "-eu", "-c", script], env=env, text=True).splitlines()
                self.assertEqual(paths, ["out/mac", "out/linux", "out/update-test-mac"] + (["out/windows"] if ref else []))

    def test_nsis_refuses_in_place_downgrades(self):
        config = WORKFLOWS.parents[1] / "krnl/crates/krnl-desktop/tauri.nsis.conf.json"
        self.assertIs(json.loads(config.read_text())["bundle"]["windows"]["allowDowngrades"], False)

    def test_the_windows_scripts_start_the_pull_request_test(self):
        paths = read_workflow(DESKTOP)["on"]["pull_request"]["paths"]
        tools = WORKFLOWS.parents[1] / "krnl/tools"
        scripts = sorted(path.name for path in tools.glob("windows-*.sh")) + ["osslsigncode-install.sh"]
        self.assertEqual(len(scripts), 4)
        for script in scripts:
            self.assertTrue(matches_paths(f"krnl/tools/{script}", paths), script)

    def test_the_installer_check_needs_every_program_and_the_open_check_the_certificate(self):
        installer = self.jobs["windows-installer"]
        ids = [step.get("id") for step in installer["steps"]]
        unpacked, check = installer["steps"][ids.index("unpacked")], installer["steps"][ids.index("signed")]
        # Unpacked and checked whether signed or not, before the signatures are.
        self.assertNotIn("if", unpacked)
        self.assertLess(ids.index("unpacked"), ids.index("signed"))
        for program in ("krnl-desktop.exe", "uninstall.exe", "nsis_tauri_utils.dll", "nsDialogs.dll", "NSISdl.dll",
                        "StartMenu.dll", "System.dll"):
            self.assertIn(program, unpacked["run"])
        self.assertIn("7z x -y", unpacked["run"])
        self.assertEqual(check["env"]["SETUP"], "${{ steps.unpacked.outputs.setup }}")
        self.assertIn('windows-check-signed.sh "$RUNNER_TEMP/certificate.pem" "$SETUP" "$RUNNER_TEMP/installer"', check["run"])
        self.assertEqual(installer["outputs"]["thumbprint"], "${{ steps.signed.outputs.thumbprint }}")
        step = self.jobs["open-windows"]["steps"][-1]
        self.assertEqual(step["env"]["EXPECTED"], "${{ needs.windows-installer.outputs.thumbprint }}")
        self.assertEqual(step["env"]["KRNL_NO_DIALOG"], "1")
        for part in ("'/P', '/UPDATE'", "Uninstall\\KRNL OS", "Thumbprint -ne $env:EXPECTED"):
            self.assertIn(part, step["run"])

    def result_script(self, installer, opened, packages):
        step = self.jobs["windows-result"]["steps"][0]
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / "output"
            output.touch()
            env = {"PATH": "/usr/bin:/bin", "GITHUB_OUTPUT": str(output),
                   "INSTALLER": installer, "OPENED": opened, "PACKAGES": packages}
            done = subprocess.run(["bash", "-e", "-c", step["run"]], env=env, capture_output=True, text=True)
            return done.returncode, output.read_text(), done.stdout

    def test_the_windows_result_offers_the_installer_only_when_every_windows_job_passed(self):
        digest = "sha256:" + "ab" * 32
        self.assertEqual(self.result_script("success", "success", digest)[:2], (0, f"packages={digest}\n"))
        for installer, opened, packages in (("failure", "skipped", ""), ("success", "failure", digest),
                                            ("success", "success", ""), ("success", "success", digest + "\nx=1")):
            with self.subTest(installer=installer, opened=opened, packages=packages):
                code, output, said = self.result_script(installer, opened, packages)
                self.assertEqual((code, output), (1, ""))
                self.assertIn("::error::", said)


class OsslsigncodeInstallTests(unittest.TestCase):
    SCRIPT = WORKFLOWS.parents[1] / "krnl/tools/osslsigncode-install.sh"

    def install(self, root, curl):
        tools = Path(root) / "tools"
        tools.mkdir()
        for name, body in {"curl": curl, "cmake": "echo cmake ran >&2; exit 1", "cc": "exit 1"}.items():
            (tools / name).write_text(f"#!/bin/bash\n{body}\n")
            (tools / name).chmod(0o755)
        env = {"PATH": f"{tools}:/usr/bin:/bin", "HOME": root, "TMPDIR": root}
        return subprocess.run(["bash", str(self.SCRIPT), str(Path(root) / "prefix")], env=env,
                              capture_output=True, text=True)

    def test_refuses_a_source_that_is_not_the_pinned_one(self):
        with tempfile.TemporaryDirectory() as root:
            # Writes a tarball that is not osslsigncode's to the -o path.
            done = self.install(root, 'while [ $# -gt 0 ]; do [ "$1" = -o ] && { echo tampered > "$2"; exit 0; }; shift; done; exit 1')
            self.assertNotEqual(done.returncode, 0)
            self.assertIn("is not the one pinned here", done.stderr)
            self.assertNotIn("cmake ran", done.stderr)
            self.assertFalse((Path(root) / "prefix/bin").exists())

    def test_keeps_a_build_already_in_place(self):
        text = self.SCRIPT.read_text()
        version = re.search(r"^version=(\S+)$", text, re.M).group(1)
        sha256 = re.search(r"^sha256=([0-9a-f]{64})$", text, re.M).group(1)
        with tempfile.TemporaryDirectory() as root:
            prefix = Path(root) / "prefix"
            (prefix / "bin").mkdir(parents=True)
            (prefix / "bin/osslsigncode").write_text(f"#!/bin/sh\necho 'osslsigncode {version}, using:'\n")
            (prefix / "bin/osslsigncode").chmod(0o755)
            (prefix / "source-sha256").write_text(sha256 + "\n")
            done = self.install(root, "echo downloaded >&2; exit 1")
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn("already", done.stdout)
            self.assertNotIn("downloaded", done.stderr)

    def test_replaces_only_its_own_files(self):
        # PREFIX may be a folder with other programs in it, such as ~/.local.
        text = self.SCRIPT.read_text()
        self.assertNotRegex(text, r'rm -[a-z]*r[a-z]* "\$prefix')
        self.assertIn('mv -f "$prefix/bin/osslsigncode.new" "$prefix/bin/osslsigncode"', text)


if __name__ == "__main__":
    unittest.main()
