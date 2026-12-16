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
            self.assertNotRegex(jobs[gate]["if"], r"(always|failure|cancelled)\(")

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
                self.assertNotRegex(cleanup["if"], r"(always|failure|cancelled)\(")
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


# Secrets that sign or publish a release, and the GitHub environment each must be read from. The owner
# keeps them there, behind the owner's approval and a rule that lets in only main and release tags.
RELEASE_ENVIRONMENTS = {"TAURI_SIGNING_": "release", "APPLE_": "release", "KRNL_RELEASES_TOKEN": "release",
                        "FLY_API_TOKEN": "krnl-cloud-core"}
RELEASE_RUNNER = ["self-hosted", "linux", "x64", "krnl-release"]
# Jobs that sign on a runner other jobs also use. Only ever shorter: the apple job leaves once the Mac
# signing runner of docs/release-runbook.md exists.
SHARED_SIGNING_RUNNERS = {("krnl-release", "apple")}


def all_jobs():
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for job_id, job in read_workflow(path.stem)["jobs"].items():
            yield path.stem, job_id, job


def labels(job):
    runner = job.get("runs-on")
    return tuple(runner) if isinstance(runner, list) else (runner,)


def texts(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield from texts(key)
            yield from texts(item)
    elif isinstance(value, list):
        for item in value:
            yield from texts(item)
    elif isinstance(value, str):
        yield value


def secrets_named(job):
    return {name.upper() for text in texts(job)
            for name in re.findall(r"secrets\s*\.\s*([A-Za-z_]\w*)", text, re.IGNORECASE)}


class ReleaseSecretTests(unittest.TestCase):
    def test_every_job_that_names_a_release_secret_reads_it_from_its_environment(self):
        found = set()
        for workflow, job_id, job in all_jobs():
            for name in secrets_named(job):
                wanted = next((env for prefix, env in RELEASE_ENVIRONMENTS.items() if name.startswith(prefix)), None)
                if wanted:
                    found.add((workflow, job_id))
                    with self.subTest(workflow=workflow, job=job_id, secret=name):
                        self.assertEqual(job.get("environment"), wanted)
        self.assertTrue({(DESKTOP, "sign"), (DESKTOP, "publish"), (DESKTOP, "releases-token"), (DESKTOP, "apple"),
                         (RUNNER, "sign"), (RUNNER, "publish"), (RUNNER, "releases-token"),
                         ("krnl-cloud-core-publish", "publish")} <= found, found)

    def test_the_linux_jobs_that_sign_or_publish_run_on_the_release_runner(self):
        for workflow in (DESKTOP, RUNNER):
            jobs = read_workflow(workflow)["jobs"]
            for job_id in ("releases-token", "sign", "publish"):
                with self.subTest(workflow=workflow, job=job_id):
                    self.assertEqual(jobs[job_id]["runs-on"], RELEASE_RUNNER)
                    self.assertNotIn("pull_request", jobs[job_id]["if"].replace("!= 'pull_request'", ""))
        # And nothing else does: the release runner holds no job that builds.
        on_release = {(workflow, job_id) for workflow, job_id, job in all_jobs() if job.get("runs-on") == RELEASE_RUNNER}
        self.assertEqual(on_release, {(w, j) for w in (DESKTOP, RUNNER) for j in ("releases-token", "sign", "publish")})

    def test_the_mac_signing_job_shares_its_runner_with_no_other_job(self):
        # Every label set a job that signs with the Developer ID runs on, against every other job.
        signing = {(workflow, job_id): labels(job) for workflow, job_id, job in all_jobs()
                   if any(name.startswith("APPLE_") for name in secrets_named(job))}
        self.assertIn((DESKTOP, "apple"), signing)
        shared = {signer for workflow, job_id, job in all_jobs() for signer, signer_labels in signing.items()
                  if labels(job) == signer_labels and (workflow, job_id) != signer}
        self.assertEqual(shared, SHARED_SIGNING_RUNNERS,
                         "a signing job shares its runner with another job: give it a runner of its own, or, "
                         "once it has one, remove it from SHARED_SIGNING_RUNNERS")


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
        self.assertEqual(jobs["sync-tests"]["runs-on"], "boat")
        self.assertEqual(jobs["core-tests"]["runs-on"], "boat")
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
        self.assertEqual(jobs["changes"]["runs-on"], "boat")
        for suite in ("app", "legacy"):
            with self.subTest(suite=suite):
                job = jobs[f"test-{suite}"]
                self.assertEqual(job["runs-on"], "boat")
                self.assertEqual(job["if"], guarded(f"needs.changes.outputs.{suite} == 'true'"))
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
        # The screen tests add no Boat VM start: they run in test-app, after its unit tests, and stop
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

    def test_fork_checks_have_no_write_token_and_run_the_package_and_policy_checks(self):
        workflow = read_workflow("fork-pr")
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        job = workflow["jobs"]["checks"]
        self.assertEqual(job["steps"][0]["with"]["persist-credentials"], "false")
        commands = "\n".join(step.get("run", "") for step in job["steps"])
        self.assertIn("python3 -B .github/ci/check-runner-cost.py", commands)
        self.assertIn("test_runner_cost.py", commands)
        folders = [step.get("working-directory") for step in job["steps"] if "npm run check" in step.get("run", "")]
        self.assertEqual(sorted(folders), ["packages/connectors", "packages/devmode"])
        self.assertNotIn("secrets.", json.dumps(workflow))

    def test_smoke_keychain_fallback_runs_where_systemd_is_new_enough(self):
        jobs = read_workflow(SMOKE)["jobs"]
        self.assertEqual(jobs["linux"]["runs-on"], "boat")
        keychain = jobs["linux-keychain"]
        # systemd-creds --user needs systemd 256: the 26.04 guest, never a Boat VM's 24.04.
        self.assertEqual(keychain["runs-on"], ["self-hosted", "linux", "x64", "krnl-2604"])
        self.assertEqual(keychain["needs"], "linux")
        self.assertEqual(keychain["if"], jobs["linux"]["if"])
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


if __name__ == "__main__":
    unittest.main()
