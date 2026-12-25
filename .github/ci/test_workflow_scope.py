import copy
import fnmatch
import hashlib
import json
import os
import re
import runpy
import shutil
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path

import yaml


WORKFLOWS = Path(__file__).resolve().parents[1] / "workflows"
APT_INSTALL = r"\bapt-get\s+(?:-o\s+\S+\s+)*install\b"
DESKTOP = "krnl-release"
RUNNER = "krnld-release"
HUB = "hub-ci"
SMOKE = "krnl-smoke"
MAC = "krnl-mac"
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


class AptLockTests(unittest.TestCase):
    def test_updates_and_installs_wait_for_the_dpkg_lock(self):
        # Check each command separately, including both sides of an && chain.
        for path in WORKFLOWS.parent.rglob("*"):
            if not path.is_file() or "__pycache__" in path.parts:
                continue
            text = path.read_text(errors="replace").replace("\\\n", "")
            for command in re.findall(r"\bapt-get\s+[^;&|()\n#]*", text):
                if re.search(r"\b(update|install)\b", command):
                    with self.subTest(path=path, command=command):
                        self.assertRegex(command, r"\s-o\s+DPkg::Lock::Timeout=300(?:\s|$)")


class CoreBuildCacheTest(unittest.TestCase):
    def test_a_change_to_the_cargo_profiles_makes_a_new_build_cache(self):
        """rust-cache makes its key from the member crates' Cargo.toml, Cargo.lock and .cargo/config.toml. It leaves out
        the root Cargo.toml, which holds the profiles. With the old key, main finds a full match and saves nothing, so
        every job builds every dependency again."""
        krnl = WORKFLOWS.parents[1] / "krnl"
        profiles = tomllib.loads((krnl / "Cargo.toml").read_text())["profile"]
        stamp = hashlib.sha256(json.dumps(profiles, sort_keys=True).encode()).hexdigest()[:12]
        self.assertIn(f"# Profiles: {stamp}\n", (krnl / ".cargo/config.toml").read_text(),
                      f"The profiles changed. Put '# Profiles: {stamp}' in krnl/.cargo/config.toml.")


class TimeLimitTests(unittest.TestCase):
    def test_every_job_has_a_time_limit(self):
        # Without one a hung step runs for six hours on GitHub's runners, and for days on ours. An
        # apt-get that never answered held Core CI on main for six hours on 24 December 2026.
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for name, job in read_workflow(path.stem)["jobs"].items():
                with self.subTest(workflow=path.stem, job=name):
                    limit = job.get("timeout-minutes", "")
                    self.assertRegex(limit, r"^[1-9][0-9]{0,2}$")
                    self.assertLessEqual(int(limit), 120)


class ReleaseWorkflowScopeTests(unittest.TestCase):
    def test_desktop_ui_build_uses_the_2204_guest(self):
        jobs = read_workflow(DESKTOP)["jobs"]
        self.assertEqual(jobs["ui"]["runs-on"], ["self-hosted", "linux", "x64", "krnl-2204"])

    def test_a_desktop_pr_never_holds_one_of_our_guests(self):
        jobs = read_workflow(DESKTOP)["jobs"]
        results = run_jobs(jobs, "pull_request")
        self.assertEqual({name: jobs[name]["runs-on"] for name in jobs if results[name] == "success"},
                         {name: "ubuntu-24.04" for name in ("ui-pr", "linux-pr", "update-linux-pr")})
        for name in ("ui-pr", "linux-pr", "update-linux-pr"):
            self.assertNotIn("secrets.", json.dumps(jobs[name]), name)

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
        release_only = "github.event_name != 'pull_request'"
        packages = {step.get("name") for step in jobs["linux"]["steps"]}
        self.assertLessEqual({"Build the .deb and the AppImage", "Check the Linux deletion policy payloads"}, packages)
        for job in ("linux", "linux-fixture", "open-linux"):
            self.assertEqual(jobs[job]["if"], release_only)
        linux_steps = jobs["linux-fixture"]["steps"]
        self.assertTrue(packages.isdisjoint({"Build the update test's two versions", "Build the live update test's old version"}))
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

    def test_the_slow_linux_builds_run_side_by_side_on_the_build_runner(self):
        builds = {DESKTOP: {"linux": "ui", "linux-fixture": "ui", "linux-live": "ui"},
                  RUNNER: {"build": None, "build-linux-arm64": None}}
        for workflow, expected in builds.items():
            jobs = read_workflow(workflow)["jobs"]
            on_build = {name: job.get("needs") for name, job in jobs.items() if "krnl-build" in job["runs-on"]}
            self.assertEqual(on_build, expected)
            # start.sh starts one runner for each, and none of them is given a secret.
            for name in on_build:
                self.assertNotIn("secrets.", json.dumps(jobs[name]), name)
        start = (WORKFLOWS.parent / "ci/build-runner/start.sh").read_text()
        self.assertIn(f"\ncount={sum(map(len, builds.values()))}\n", start)
        self.assertIn("linux-live", read_workflow(DESKTOP)["jobs"]["publish"]["needs"])

    def test_the_build_runner_matches_the_guests(self):
        ci = WORKFLOWS.parent / "ci"
        guest = (ci / "runner/ci-runner.py").read_text()
        dockerfile = (ci / "build-runner/Dockerfile").read_text()
        version = re.search(r'^RUNNER_VERSION = "(.*)"', guest, re.M)[1]
        checksum = re.search(r'^RUNNER_SHA256 = "(.*)"', guest, re.M)[1]
        self.assertIn(f"/v{version}/actions-runner-linux-x64-{version}.tar.gz", dockerfile)
        self.assertIn(checksum, dockerfile)
        self.assertIn("FROM ubuntu:22.04", dockerfile)
        # The gate that refuses a fork's pull request is in the image and named as the job's hook.
        self.assertIn("COPY --chmod=755 runner/job-gate.sh /usr/local/lib/krnl-ci/job-gate.sh", dockerfile)
        self.assertIn("ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/krnl-ci/job-gate.sh", dockerfile)

    def test_fast_build_only_applies_to_the_two_throwaway_appimages(self):
        workflow = read_workflow(DESKTOP)
        flags = {"CARGO_PROFILE_RELEASE_LTO": "off", "CARGO_PROFILE_RELEASE_OPT_LEVEL": "0",
                 "CARGO_PROFILE_RELEASE_CODEGEN_UNITS": "256"}
        self.assertEqual({key: workflow["jobs"]["linux-pr"]["env"].get(key) for key in flags}, flags)
        for name, job in workflow["jobs"].items():
            if name != "linux-pr":
                self.assertTrue(flags.keys().isdisjoint(job.get("env", {})), name)
            for step in job.get("steps", []):
                self.assertTrue(flags.keys().isdisjoint(step.get("env", {})), name)
        self.assertTrue(flags.keys().isdisjoint(workflow.get("env", {})))

    def test_desktop_pr_update_installs_zstd_before_restoring_fixture(self):
        job = read_workflow(DESKTOP)["jobs"]["update-linux-pr"]
        self.assertEqual(job["runs-on"], "ubuntu-24.04")
        steps = job["steps"]
        restore = next(step for step in steps if step.get("uses", "").startswith("actions/cache/restore@"))
        setup = "\n".join(step.get("run", "") for step in steps[:steps.index(restore)])
        self.assertRegex(setup, APT_INSTALL + r"[^\n]*\bzstd\b")

    def test_jobs_that_open_the_app_check_out_what_the_smoke_test_reads(self):
        root = WORKFLOWS.parents[1]
        smoke = (root / "krnl/tools/smoke.mjs").read_text()
        reads = [
            (root / "krnl/tools" / path).resolve().relative_to(root).as_posix()
            for path in re.findall(r"new URL\('([^']+)', import\.meta\.url\)", smoke)
        ]
        self.assertIn("krnl/crates/krnl-api/src/themes.json", reads)
        opened = []
        for name, job in read_workflow(DESKTOP)["jobs"].items():
            steps = job.get("steps", [])
            if not any(re.search(r"smoke\.mjs|update-test\.sh (run|live) ", step.get("run", "")) for step in steps):
                continue
            checkout = next(step for step in steps if step.get("uses", "").startswith("actions/checkout@"))
            folders = checkout.get("with", {}).get("sparse-checkout", "").split()
            opened.append(name)
            for path in reads if folders else []:
                with self.subTest(job=name, path=path):
                    self.assertTrue(any(path.startswith(folder + "/") for folder in folders))
        self.assertEqual(sorted(opened), ["open-linux", "update-linux", "update-linux-pr", "update-live-linux"])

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
            "hub/shared/api.ts": {HUB, SMOKE, "krnl-ci"},
            "hub/scripts/vite.ts": {HUB, SMOKE},
            "hub/vite.desktop.config.ts": {HUB, DESKTOP, SMOKE},
            "hub/vite.config.ts": {HUB, SMOKE},
            "hub/scripts/devmodeBundle.ts": {HUB, SMOKE},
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
            "krnl/tools/krnld-mac-check.sh": CORE_WORKFLOWS | {RUNNER},
            # The desktop app and krnld use none of these.
            "krnl/crates/krnl-cloud/src/main.rs": {"krnl-ci"},
            "krnl/crates/krnl-sync/src/lib.rs": {"krnl-ci"},
            "krnl/crates/krnl-identity/src/lib.rs": {"krnl-ci"},
            "krnl/tools/cloud-image.mjs": {"krnl-ci"},
            "krnl/tools/cloud-door/worker.js": {"krnl-ci"},
            "krnl/Dockerfile.cloud": {"krnl-ci"},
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
        for name in [*SCOPED, "repo-policy", "windows-ci", "krnl-cloud-image"]:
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
        [checks] = [step for step in steps if "tools/side-by-side.py" in step.get("run", "")]
        self.assertLess(steps.index(cache), steps.index(checks))
        for command in ("cargo clippy -p krnl-desktop --all-targets --locked -- -D warnings",
                        "cargo test -p krnl-desktop --locked",
                        "cargo check -p krnl-desktop --features krnl-api/test-identities --locked",
                        "krnl-desktop must not be built with krnl-api's test-identities feature"):
            self.assertIn(command, checks["run"])
        # Only an exact cache leaves nothing to build twice. What a copy of target builds is also thrown
        # away, so a run that saves the cache must work in one.
        self.assertEqual(cache["id"], "cache")
        self.assertEqual(checks["env"]["IN_TURN"], "${{ steps.cache.outputs.cache-hit != 'true' && 'yes' || '' }}")
        self.assertIn("side-by-side.py ${IN_TURN:+--in-turn} ", checks["run"])
        # Both lanes run this build script from one checkout, and Tauri writes files there.
        build = (WORKFLOWS.parents[1] / "krnl/crates/krnl-desktop/build.rs").read_text()
        self.assertIn("turn.lock()", build)
        self.assertLess(build.index("turn.lock()"), build.index("tauri_build::try_build("))

    def test_jobs_a_pull_request_waits_for_restore_the_dependencies(self):
        # A cold build of the core's dependencies takes over a minute in each job. Only main writes a
        # cache: a pull request's would push main's past GitHub's limit for the repository.
        only_main = "${{ github.ref == 'refs/heads/main' }}"
        cargo = re.compile(r"\bcargo (build|check|clippy|test)\b|test-identities\.py --locked|tools/core_tests\.py|^npm (test|run build:test-core)$", re.MULTILINE)
        found = {}
        for workflow in ("krnl-ci", HUB, SMOKE):
            for name, job in read_workflow(workflow)["jobs"].items():
                steps = job.get("steps", [])
                builds = [i for i, step in enumerate(steps) if cargo.search(step.get("run", ""))]
                if job["runs-on"] != "ubuntu-24.04" or not builds:
                    continue
                caches = [i for i, step in enumerate(steps) if step.get("uses", "").startswith("Swatinem/rust-cache@")]
                if name == "sync-tests":
                    self.assertEqual(caches, [], "the sync suite builds cold (krnl-ci.yml says why)")
                    continue
                with self.subTest(workflow=workflow, job=name):
                    self.assertEqual(len(caches), 1)
                    self.assertLess(caches[0], builds[0])
                    options = steps[caches[0]]["with"]
                    self.assertEqual(options["workspaces"], "krnl")
                    restores_only = workflow == HUB or name in ("core-checks-identities", "core-api-tests")
                    self.assertEqual(options["save-if"], "false" if restores_only else only_main)
                    found[(workflow, name)] = options.get("shared-key")
        self.assertEqual(found, {
            ("krnl-ci", "core-checks"): None,
            ("krnl-ci", "core-checks-identities"): "core-checks",
            ("krnl-ci", "core-tests"): None,
            ("krnl-ci", "core-api-tests"): "test-core",
            ("krnl-ci", "test-identities"): "test-core",
            ("krnl-ci", "desktop"): None,
            (HUB, "test-core"): "test-core",
            (SMOKE, "linux"): None,
        })

    def test_the_jobs_that_share_a_cache_can_restore_it(self):
        # rust-cache's key covers the job's CARGO_ settings and toolchains, so the three must match.
        writer = read_workflow("krnl-ci")
        core, hub = writer["jobs"]["test-identities"], read_workflow(HUB)["jobs"]["test-core"]
        api = writer["jobs"]["core-api-tests"]
        settings = lambda env: {key: value for key, value in env.items() if re.match("CARGO|CC|CFLAGS|CXX|CMAKE|RUST", key)}
        self.assertEqual(settings({**writer["env"], **core["env"]}), settings(hub["env"]))
        self.assertEqual(settings(core["env"]), settings(api["env"]))
        toolchain = lambda job: next(
            (step["uses"], step["with"]) for step in job["steps"] if step.get("uses", "").startswith("dtolnay/rust-toolchain@"))
        self.assertEqual(toolchain(core), toolchain(hub))
        self.assertEqual(toolchain(core), toolchain(api))

    def test_the_core_s_tests_are_split_and_none_is_left_out(self):
        jobs = read_workflow("krnl-ci")["jobs"]
        run = lambda job: [step["run"] for step in jobs[job]["steps"] if "tools/core_tests.py" in step.get("run", "")]
        [rest] = run("core-tests")
        self.assertTrue(rest.endswith("tools/core_tests.py rest"))
        [api] = run("core-api-tests")
        self.assertTrue(api.endswith("tools/core_tests.py api ${{ matrix.part }}"))
        parts = jobs["core-api-tests"]["strategy"]["matrix"]["part"]
        self.assertEqual(parts, [f"{i}/{len(parts)}" for i in range(1, len(parts) + 1)])
        self.assertEqual(jobs["core-api-tests"]["strategy"]["fail-fast"], "false")
        # Nothing can skip one part and run the other, and the release gate asks for each by name.
        gates = (WORKFLOWS.parents[1] / "krnl/tools/gates.mjs").read_text()
        self.assertIn("'core tests',", gates)
        for part in parts:
            self.assertIn(f"'core tests (krnl-api {part})',", gates)
        for job in ("core-tests", "core-api-tests"):
            self.assertNotIn("needs", jobs[job])
            self.assertEqual(jobs[job]["if"], "github.event_name != 'schedule'")

    def test_the_release_gate_asks_only_for_jobs_that_exist(self):
        # The gate finds a job by its name. One that is renamed or removed would never pass again.
        gates = (WORKFLOWS.parents[1] / "krnl/tools/gates.mjs").read_text()
        for constant, workflow in (("CORE_JOBS", "krnl-ci"), ("MAC_JOBS", MAC)):
            [listed] = re.findall(rf"const {constant} = \[(.*?)\];", gates, re.S)
            wanted = re.findall(r"'([^']+)'", listed)
            self.assertTrue(wanted)
            names = set()
            for job in read_workflow(workflow)["jobs"].values():
                parts = job.get("strategy", {}).get("matrix", {}).get("part", [""])
                names |= {job["name"].replace("${{ matrix.part }}", part) for part in parts}
            self.assertEqual(set(wanted) - names, set(), workflow)
            self.assertIn(f"workflow(runs, '{read_workflow(workflow)['name']}', {constant})", gates)

    def test_core_checks_fills_the_cache_its_second_job_restores(self):
        # The second job builds some dependencies with other features. It can't write the cache, so on
        # main the first builds them too whenever it is about to write a new one.
        jobs = read_workflow("krnl-ci")["jobs"]
        first, second = jobs["core-checks"], jobs["core-checks-identities"]
        fill = next(step for step in first["steps"] if step.get("name", "").startswith("Fill the cache"))
        self.assertEqual(fill["if"], "github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'")
        [cache] = [step for step in first["steps"] if step.get("id") == "cache"]
        self.assertTrue(cache["uses"].startswith("Swatinem/rust-cache@"))
        checks = [step["run"] for step in second["steps"] if "cargo " in step.get("run", "")]
        self.assertEqual(len(checks), 2)
        for check in checks:
            self.assertIn(check.strip(), fill["run"])
        # Neither waits for the other, and both run whenever Core CI does, but not on the schedule.
        for job in (first, second):
            self.assertNotIn("needs", job)
            self.assertEqual(job["if"], "github.event_name != 'schedule'")
            self.assertNotIn("env", job, "a CARGO_ setting in one job would change its cache key")

    def test_parked_crates_have_their_own_suite(self):
        workflow = read_workflow("krnl-ci")
        jobs = workflow["jobs"]
        self.assertIn("schedule", workflow["on"])
        self.assertIn("github.event_name == 'schedule'", jobs["sync-tests"]["if"])
        self.assertIn("needs.changes.outputs.sync == 'true'", jobs["sync-tests"]["if"])
        self.assertEqual(jobs["sync-tests"]["runs-on"], "ubuntu-24.04")
        self.assertEqual(jobs["core-tests"]["runs-on"], "ubuntu-24.04")
        # The tests' command is in core_tests.py.
        script = runpy.run_path(str(WORKFLOWS.parents[1] / "krnl/tools/core_tests.py"))
        clippy = next(step["run"] for step in jobs["core-checks"]["steps"] if "--workspace" in step.get("run", ""))
        for job, command in {"core-checks": clippy, "core-tests": " ".join(script["WORKSPACE"])}.items():
            self.assertIn("github.event_name != 'schedule'", jobs[job]["if"])
            for crate in ("krnl-sync", "krnl-identity"):
                self.assertIn(f"--exclude {crate}", command)
        for command in ("clippy", "test"):
            self.assertTrue(any(
                f"cargo {command} -p krnl-identity -p krnl-sync --features krnl-identity/testkit" in step.get("run", "")
                for step in jobs["sync-tests"]["steps"]
            ))

    def test_the_uncached_suite_does_not_optimise_every_dependency(self):
        # It has no cache, so it would pay for that on every run. Its tests are no faster for it.
        steps = read_workflow("krnl-ci")["jobs"]["sync-tests"]["steps"]
        builds = [step["run"] for step in steps if re.search(r"\bcargo (build|check|clippy|test)\b", step.get("run", ""))]
        self.assertEqual(len(builds), 2)
        for command in builds:
            self.assertIn(""" --config 'profile.dev.package."*".opt-level=0' """, command)

    def test_optional_suites_wait_only_for_the_diff(self):
        jobs = read_workflow("krnl-ci")["jobs"]
        changes = jobs["changes"]
        self.assertEqual(changes["outputs"], {"sync": "${{ steps.scope.outputs.sync }}",
                                              "identities": "${{ steps.identities.outputs.run }}",
                                              "desktop": "${{ steps.desktop.outputs.run }}"})
        self.assertEqual(changes["steps"][0]["with"]["fetch-depth"], "2")
        for name in ("sync-tests", "test-identities", "desktop"):
            self.assertEqual(jobs[name]["needs"], "changes")
            self.assertEqual(jobs[name]["runs-on"], "ubuntu-24.04")
        self.assertNotIn("needs", jobs["core-tests"])
        self.assertIn("test-identities.py --locked", jobs["test-identities"]["steps"][-1]["run"])
        self.assertIn("needs.changes.outputs.identities == 'true'", jobs["test-identities"]["if"])
        for enabled in ([], ["identities"], ["sync"], ["desktop"], ["identities", "sync", "desktop"]):
            outputs = {"changes": {key: "true" for key in enabled}}
            for fork in (False, True):
                results = run_jobs(jobs, "pull_request", fork=fork, outputs=outputs, failing=["core-checks"])
                self.assertEqual(results["sync-tests"], "success" if "sync" in enabled else "skipped")
                self.assertEqual(results["test-identities"], "success" if "identities" in enabled else "skipped")
                self.assertEqual(results["desktop"], "success" if "desktop" in enabled else "skipped")
        for event in ("push", "workflow_dispatch", "schedule"):
            results = run_jobs(jobs, event)
            self.assertEqual(results["test-identities"], "skipped" if event == "schedule" else "success")
            self.assertEqual(results["desktop"], "skipped" if event == "schedule" else "success")
            self.assertEqual(results["sync-tests"], "skipped" if event == "push" else "success")

    def test_core_change_detector_covers_parked_crates_and_dependencies(self):
        workflow = read_workflow("krnl-ci")
        detect = next(step["run"] for step in workflow["jobs"]["changes"]["steps"] if step.get("id") == "scope")
        identities = next(step["run"] for step in workflow["jobs"]["changes"]["steps"] if step.get("id") == "identities")
        desktop = next(step["run"] for step in workflow["jobs"]["changes"]["steps"] if step.get("id") == "desktop")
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
                "krnl/crates/krnl-docs/src/lib.rs": True,
                "krnl/crates/krnl-keys/src/lib.rs": True,
                "krnl/Cargo.toml": True,
                "krnl/Cargo.lock": True,
                "krnl/.cargo/config.toml": True,
                "krnl/rust-toolchain.toml": True,
                "krnl/crates/krnl-api/src/lib.rs": False,
                ".github/ci/test-identities.py": False,
                "krnl/crates/krnld/src/main.rs": False,
                "krnl/crates/krnl-desktop/src/main.rs": False,
                "krnl/crates/krnl-cloud/src/main.rs": False,
                "krnl/tools/cloud-door/worker.js": False,
                "krnl/Dockerfile.cloud": False,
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
                    output.write_text("")
                    subprocess.run(
                        ["bash", "-eo", "pipefail", "-c", identities],
                        cwd=root, env={"GITHUB_OUTPUT": str(output)}, check=True,
                    )
                    unused = ("krnl/crates/krnl-sync/", "krnl/crates/krnl-identity/", "krnl/crates/krnl-cloud/",
                              "krnl/tools/cloud-", "krnl/Dockerfile.")
                    needed = not path.startswith((*unused, "krnl/crates/krnld/", "krnl/crates/krnl-desktop/"))
                    self.assertEqual(output.read_text(), "run=true\n" if needed else "")
                    output.write_text("")
                    subprocess.run(
                        ["bash", "-eo", "pipefail", "-c", desktop],
                        cwd=root, env={"GITHUB_OUTPUT": str(output)}, check=True,
                    )
                    needed = not path.startswith((*unused, ".github/ci/"))
                    self.assertEqual(output.read_text(), "run=true\n" if needed else "")

    def test_hub_app_jobs_use_a_hosted_runner_and_start_together(self):
        jobs = read_workflow(HUB)["jobs"]
        self.assertEqual(jobs["changes"]["runs-on"], "ubuntu-24.04")
        for name in ("test-units", "test-core"):
            self.assertEqual(jobs[name]["runs-on"], "ubuntu-24.04")
            self.assertEqual(jobs[name]["needs"], "changes")
            self.assertEqual(jobs[name]["if"], "needs.changes.outputs.app == 'true'")
        # A failure in one shard must not hide the other's.
        self.assertEqual(jobs["test-core"]["strategy"], {"fail-fast": "false", "matrix": {"shard": ["1", "2", "3"]}})

    def test_hub_app_jobs_run_every_test_once(self):
        jobs = read_workflow(HUB)["jobs"]
        shards = jobs["test-core"]["strategy"]["matrix"]["shard"]
        commands = []
        for name, job in jobs.items():
            for shard in shards if "strategy" in job else [""]:
                for step in job["steps"]:
                    condition = step.get("if", "")
                    only = re.fullmatch(r"matrix\.shard == (\d+)", condition)
                    if condition == "failure()" or (only and only[1] != shard):
                        continue
                    for line in step.get("run", "").replace('"$SHARD', f'"{shard}').splitlines():
                        guard = re.fullmatch(r'if \[ "(\d*)" = (\d+) \]; then (.+); fi', line.strip())
                        if guard and guard[1] != guard[2]:
                            continue
                        command = guard[3] if guard else line.strip()
                        if re.search(r"\bvitest run\b|\bnpm (test|run test:)|\bplaywright test\b", command):
                            self.assertIn(condition, ("", only[0] if only else ""), step)
                            commands.append(command)
        # Vitest's projects as a name and all the others, and the screens as the home page and all the others,
        # so a new one of either is run. Each shard count is the number of shards.
        self.assertEqual(sorted(commands), sorted([
            "npx vitest run --project='!core' --maxWorkers=4",
            "npx vitest run --project=core --maxWorkers=4",
            "npm run test:e2e",
            *(f'npm run test:home -- --shard="{shard}/{len(shards)}"' for shard in shards),
            *(f'npm run test:screens -- --project=app --shard="{shard}/{len(shards)}"' for shard in shards),
        ]))

    def test_hub_background_steps_are_waited_for_before_the_core_is_used(self):
        steps = read_workflow(HUB)["jobs"]["test-core"]["steps"]
        at = lambda key, value: next(i for i, step in enumerate(steps) if value in step.get(key, ""))
        waits = {}
        for i, step in enumerate(steps):
            for name in [step["wait"]] if isinstance(step.get("wait"), str) else step.get("wait", []):
                waits[name] = i
        started = {step["id"]: i for i, step in enumerate(steps) if step.get("background") == "true"}
        self.assertEqual(started.keys(), waits.keys())
        for name in started:
            self.assertLess(started[name], waits[name])
        # Chromium's packages and the core's both need apt, and its tests need the hub's packages.
        self.assertLess(waits["packages"], started["home"])
        self.assertLess(waits["libraries"], started["home"])
        self.assertLess(waits["libraries"], at("run", "build:test-core"))
        # The screens' report folder and the processors are free again before the next tests.
        for tests in ("--project=core", "--project=app"):
            self.assertLess(at("run", "build:test-core"), at("run", tests))
            self.assertLess(waits["home"], at("run", tests))
        self.assertNotIn("background", steps[at("run", "--project=app")])

    def test_a_package_is_checked_only_when_it_changed(self):
        jobs = read_workflow(HUB)["jobs"]
        for changed in ([], ["devmode"], ["connectors"], ["devmode", "connectors"]):
            outputs = {"changes": {name: "true" for name in changed}}
            for fork in (False, True):
                results = run_jobs(jobs, "pull_request", fork=fork, outputs=outputs)
                for name in ("devmode", "connectors"):
                    self.assertEqual(results[f"{name}-package"], "success" if name in changed else "skipped")

    def test_hub_screens_use_built_bundles_and_keep_their_report(self):
        steps = read_workflow(HUB)["jobs"]["test-core"]["steps"]
        screens = next(step for step in steps if "npm run test:screens" in step.get("run", ""))
        self.assertEqual(screens["env"]["SCREENS_BUILT"], "1")
        self.assertIn("--only-shell chromium", "".join(step.get("run", "") for step in steps))
        report = steps[-1]
        self.assertEqual(report["if"], "failure()")
        self.assertIn("${{ matrix.shard }}", report["with"]["name"])
        self.assertIn("krnl-screens-report", report["with"]["path"])

    def test_hub_app_tests_cannot_skip_the_scope_tests(self):
        for name in ("test-units", "test-core"):
            job = read_workflow(HUB)["jobs"][name]
            self.assertEqual(job["env"]["ATLAS_REQUIRE_SCOPES"], "1")
            steps = job["steps"]
            setup = next(i for i, step in enumerate(steps) if "user-scopes.sh" in step.get("run", ""))
            tests = next(i for i, step in enumerate(steps) if "vitest run" in step.get("run", ""))
            self.assertLess(setup, tests)

    def test_smoke_keychain_fallback_runs_where_systemd_is_new_enough(self):
        jobs = read_workflow(SMOKE)["jobs"]
        self.assertEqual(jobs["linux"]["runs-on"], "ubuntu-24.04")
        keychain = jobs["linux-keychain"]
        # systemd-creds --user needs systemd 256: the 26.04 guest, never GitHub's 24.04.
        self.assertEqual(keychain["runs-on"], ["self-hosted", "linux", "x64", "krnl-2604"])
        self.assertEqual(keychain["needs"], "linux")
        # The same runs as the Linux smoke, less a fork's pull request, which never reaches the guest,
        # and a pull request that changes nothing the job reads.
        self.assertEqual(keychain["if"], f"{guarded(jobs['linux']['if'])} && needs.linux.outputs.keychain == 'true'")
        commands = [step.get("run", "") for step in keychain["steps"]]
        self.assertTrue(any('"$tests" --ignored' in command for command in commands))
        self.assertTrue(any("--no-keyring" in command for command in commands))
        self.assertFalse(any("--no-keyring" in step.get("run", "") or "--ignored" in step.get("run", "")
                             for step in jobs["linux"]["steps"]))

    def test_the_keychain_job_skips_a_pull_request_that_only_changes_pages(self):
        jobs = read_workflow(SMOKE)["jobs"]
        for event in ("pull_request", "push", "workflow_dispatch", "schedule"):
            for applies in ("true", ""):
                results = run_jobs(jobs, event, outputs={"linux": {"keychain": applies}})
                self.assertEqual(results["linux-keychain"], "success" if applies else "skipped")
        checkout, detect = jobs["linux"]["steps"][:2]
        self.assertEqual(checkout["with"]["fetch-depth"], "2")
        self.assertEqual(detect["working-directory"], ".")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                subprocess.run([
                    "git", "-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
                    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args,
                ], cwd=root, check=True)

            git("init", "-q", "--template=")
            git("commit", "-qm", "Base", "--allow-empty")
            for path, applies in {
                "krnl/crates/krnl-keys/src/lib.rs": True,
                "krnl/crates/krnl-api/src/lib.rs": True,
                "krnl/tools/smoke.mjs": True,
                "krnl/Cargo.lock": True,
                "hub/desktop/authkit.tsx": True,
                "hub/vite.desktop.config.ts": True,
                ".github/workflows/krnl-smoke.yml": True,
                "hub/src/app/App.tsx": False,
                "hub/shared/api.ts": False,
                "hub/package-lock.json": False,
            }.items():
                with self.subTest(path=path):
                    file = root / path
                    file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_text("fixture\n")
                    git("add", "--", path)
                    git("commit", "-qm", "Change one file")
                    for event in ("pull_request", "push"):
                        output = root / "output"
                        output.write_text("")
                        subprocess.run(["bash", "-eo", "pipefail", "-c", detect["run"]], cwd=root,
                                       env={"GITHUB_OUTPUT": str(output), "EVENT": event}, check=True)
                        self.assertEqual(output.read_text(), "run=true\n" if applies or event == "push" else "")

    def test_the_keychain_guest_compiles_nothing(self):
        # Pull requests queue for this guest, so the Linux smoke job builds what it runs.
        jobs = read_workflow(SMOKE)["jobs"]
        guest = jobs["linux-keychain"]["steps"]
        self.assertFalse([step for step in guest if re.search(r"cargo (build|check|test)|rustc", step.get("run", ""))
                          or "rust-toolchain" in step.get("uses", "")])
        steps = jobs["linux"]["steps"]
        built = next(i for i, step in enumerate(steps) if "cargo test -p krnl-keys --lib " in step.get("run", ""))
        handed = next(i for i, step in enumerate(steps) if step.get("uses", "").startswith("actions/upload-artifact@"))
        self.assertLess(built, handed)
        # Only the library's test program is handed on, so an ignored test anywhere else would never run.
        crate = WORKFLOWS.parents[1] / "krnl/crates/krnl-keys"
        ignored = [path.relative_to(crate).parts[0] for path in crate.rglob("*.rs") if "#[ignore" in path.read_text()]
        self.assertEqual(set(ignored), {"src"})
        # And its checkout holds what it reads.
        checkout = next(step for step in guest if step.get("uses", "").startswith("actions/checkout@"))
        folders = checkout["with"]["sparse-checkout"].split()
        smoke = (WORKFLOWS.parents[1] / "krnl/tools/smoke.mjs").read_text()
        reads = {os.path.normpath(f"krnl/tools/{path}")
                 for path in re.findall(r"new URL\('([^']+)', import\.meta\.url\)", smoke)}
        reads |= {step["working-directory"] + "/" for step in guest if "working-directory" in step}
        for path in {"krnl/tools/smoke.mjs", *reads}:
            self.assertTrue(any(path.startswith(folder + "/") for folder in folders), path)

    def test_test_identities_only_repeats_the_snapshot_test_with_the_health_request(self):
        ci = WORKFLOWS.parent / "ci"
        selector = runpy.run_path(str(ci / "test-identities.py"))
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


class MacCheckTests(unittest.TestCase):
    def test_only_the_mac_check_waits_for_a_hosted_mac(self):
        # GitHub often has none. The wait is 15 minutes, and the next run on main queues behind it.
        waiting = {(path.stem, name) for path in WORKFLOWS.glob("*.yml")
                   for name, job in read_workflow(path.stem)["jobs"].items() if "macos" in str(job.get("runs-on"))}
        self.assertEqual(waiting, {(MAC, "mac")})
        workflow = read_workflow(MAC)
        self.assertEqual(set(workflow["on"]), {"push", "workflow_dispatch"})
        self.assertEqual(workflow["on"]["push"]["branches"], ["main"])
        for event in ("push", "workflow_dispatch"):
            self.assertEqual(run_jobs(workflow["jobs"], event), {"mac": "success", "again": "skipped"})
        for pattern in read_workflow("krnl-ci")["on"]["push"]["paths"]:
            if not pattern.startswith("!") and not pattern.startswith(".github/"):
                self.assertTrue(matches_paths(pattern.replace("**", "changed.rs"), workflow["on"]["push"]["paths"]), pattern)

    def test_one_mac_covers_the_smoke_and_core_checks(self):
        steps = read_workflow(MAC)["jobs"]["mac"]["steps"]
        commands = [step.get("run", "") for step in steps]
        opened = commands.index("node tools/smoke.mjs --bin target/debug/krnl-desktop")
        self.assertLess(commands.index("cargo build -p krnl-desktop --features smoke --locked"), opened)
        for command in ("cargo build --workspace --locked", "cargo test --workspace --exclude krnl-desktop --locked"):
            step = next(step for step in steps if command in step.get("run", ""))
            self.assertGreater(steps.index(step), opened)
            self.assertEqual(normalized(step["if"]), "!cancelled() && steps.core.outputs.run == 'true'")

    def test_the_core_is_tested_when_it_changed_since_the_last_commit_that_passed(self):
        detect = next(step for step in read_workflow(MAC)["jobs"]["mac"]["steps"] if step.get("id") == "core")
        self.assertEqual(detect["working-directory"], ".")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            (Path(directory) / "bin").mkdir()
            root.mkdir()
            # Stands in for GitHub: the last commit that passed, or no answer.
            gh = Path(directory) / "bin/gh"
            gh.write_text('#!/bin/sh\n[ "$PASSED" != "no answer" ] || exit 1\necho "$PASSED"\n')
            gh.chmod(0o755)

            def git(*args):
                return subprocess.run([
                    "git", "-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid",
                    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args,
                ], cwd=root, check=True, stdout=subprocess.PIPE, text=True).stdout.strip()

            def change(path):
                file = root / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(f"{path} after {git('rev-parse', 'HEAD')}\n")
                git("add", "--", path)
                git("commit", "-qm", "Change one file")

            def tests_the_core(passed, event="push"):
                output = root.parent / "output"
                output.write_text("")
                subprocess.run(["bash", "-eo", "pipefail", "-c", detect["run"]], cwd=root, check=True,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               env={"PATH": f"{gh.parent}:{os.environ['PATH']}", "GITHUB_OUTPUT": str(output),
                                    "GITHUB_REPOSITORY": "KRNL-Studio/krnl-os", "EVENT": event, "PASSED": passed})
                self.assertIn(output.read_text(), ("run=true\n", ""))
                return bool(output.read_text())

            git("init", "-q", "--template=")
            git("commit", "-qm", "Base", "--allow-empty")
            for path, applies in {
                "krnl/crates/krnl-api/src/lib.rs": True,
                "krnl/Cargo.lock": True,
                "hub/shared/api.ts": True,
                "hub/package.json": True,
                "docs/release-notes/example.md": True,
                ".github/workflows/krnl-mac.yml": True,
                "hub/src/App.tsx": False,
                "docs/krnld.md": False,
            }.items():
                with self.subTest(path=path):
                    passed = git("rev-parse", "HEAD")
                    change(path)
                    self.assertEqual(tests_the_core(passed), applies)
            # The push that changed the core had no Mac, and the next one changed only a page.
            passed = git("rev-parse", "HEAD")
            change("krnl/crates/krnl-store/src/lib.rs")
            change("hub/src/App.tsx")
            self.assertTrue(tests_the_core(passed))
            # By hand it always tests, and also when the last pass cannot be told or fetched.
            passed = git("rev-parse", "HEAD")
            self.assertFalse(tests_the_core(passed))
            self.assertTrue(tests_the_core(passed, "workflow_dispatch"))
            for unknown in ("", "no answer", "0" * 40):
                self.assertTrue(tests_the_core(unknown), unknown)

    def test_a_mac_job_that_did_not_pass_asks_whether_to_start_again(self):
        workflow = read_workflow(MAC)
        for event in ("push", "workflow_dispatch"):
            self.assertEqual(run_jobs(workflow["jobs"], event, failing=["mac"])["again"], "success")
        # GitHub gives a job whose Mac never came the result "abandoned". failure() and cancelled() both miss it.
        self.assertEqual(normalized(workflow["jobs"]["again"]["if"]), "always() && needs.mac.result != 'success'")
        again = read_workflow(f"{MAC}-again")
        self.assertEqual(set(again["on"]), {"workflow_dispatch"})
        self.assertEqual(set(again["on"]["workflow_dispatch"]["inputs"]), {"run"})
        # The run waits for the one that started it, so the two must not share a place in a queue.
        self.assertNotEqual(workflow["concurrency"]["group"], again["concurrency"]["group"])

    def test_the_code_under_test_cannot_start_workflows(self):
        jobs = read_workflow(MAC)["jobs"]
        self.assertEqual(read_workflow(MAC)["permissions"], {"contents": "read", "actions": "read"})
        self.assertNotIn("permissions", jobs["mac"])
        self.assertEqual(jobs["again"]["permissions"], {"actions": "write"})
        self.assertEqual([list(step) for step in jobs["again"]["steps"]], [["name", "env", "run"]])
        again = read_workflow(f"{MAC}-again")
        self.assertEqual(again["permissions"], {"contents": "read"})
        self.assertEqual([step.get("run", "") for step in again["jobs"]["again"]["steps"]],
                         ["", 'python3 -B .github/ci/mac-again.py "$RUN"'])


class CloudImageWorkflowTests(unittest.TestCase):
    NAME = "krnl-cloud-image"

    def test_the_image_check_never_holds_one_of_our_guests(self):
        jobs = read_workflow(self.NAME)["jobs"]
        pr = jobs["image-pr"]
        main = jobs["image"]
        self.assertEqual(pr["runs-on"], "ubuntu-24.04")
        self.assertEqual(main["runs-on"], "ubuntu-24.04")
        self.assertEqual(pr["steps"], main["steps"])
        self.assertEqual(pr["env"], main["env"])
        self.assertEqual(run_jobs(jobs, "pull_request"), {"image": "skipped", "image-pr": "success"})
        self.assertEqual(run_jobs(jobs, "pull_request", fork=True), {"image": "skipped", "image-pr": "skipped"})
        for event in ("push", "workflow_dispatch"):
            self.assertEqual(run_jobs(jobs, event), {"image": "success", "image-pr": "skipped"})

    def test_only_the_keychain_job_holds_the_one_guest_it_can_run_on(self):
        # A guest runs one job at a time, and every pull request that builds the app waits for this one.
        # The core publish starts only by hand.
        jobs = {(path.stem, name) for path in WORKFLOWS.glob("*.yml")
                for name, job in read_workflow(path.stem)["jobs"].items() if "krnl-2604" in job.get("runs-on", [])}
        self.assertEqual(jobs, {("krnl-smoke", "linux-keychain"), ("krnl-cloud-core-publish", "publish")})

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

    def test_a_pull_request_takes_the_crates_main_compiled_and_only_main_keeps_them(self):
        steps = read_workflow(self.NAME)["jobs"]["image-pr"]["steps"]

        def index(text):
            [found] = [i for i, step in enumerate(steps) if text in step.get("run", "") + step.get("uses", "")]
            return found

        restore, load, build = index("actions/cache/restore@"), index("--target load"), index("--file krnl/Dockerfile.cloud")
        pack, save = index("--target save"), index("actions/cache/save@")
        self.assertEqual([restore, load, build, pack, save], sorted([restore, load, build, pack, save]))
        # Main and a run by hand look the key up and compile everything, as the shipped image is built.
        self.assertEqual(steps[restore]["with"]["lookup-only"], "${{ github.event_name != 'pull_request' }}")
        self.assertTrue(steps[load]["if"].startswith("github.event_name == 'pull_request' && "))
        for step in (steps[pack], steps[save]):
            self.assertEqual(step["if"], "github.ref == 'refs/heads/main' && steps.crates.outputs.cache-hit != 'true'")
        self.assertEqual(steps[save]["with"]["key"], "${{ steps.crates.outputs.cache-primary-key }}")
        # Cargo does not see a new base image or system library, so another Dockerfile's crates never match.
        for key in ("key", "restore-keys"):
            self.assertIn("'krnl/Dockerfile.cloud'", steps[restore]["with"][key].split("}}")[0])
        self.assertTrue(steps[restore]["with"]["key"].endswith("-${{ steps.needs.outputs.crates }}"))
        self.assertLess(index("cloud-image-crates-key.py krnl"), restore)
        self.assertFalse([step for step in steps if step.get("uses", "").startswith("actions/cache@")])

    def test_a_release_keeps_the_same_crates_and_a_new_outside_crate_does_not(self):
        # Each key is a cache entry of about 260 MB, so only what krnl-cloud compiles from outside may change it.
        key = runpy.run_path(str(WORKFLOWS.parent / "ci/cloud-image-crates-key.py"))["key"]
        krnl = WORKFLOWS.parents[1] / "krnl"
        real = [tomllib.loads((krnl / name).read_text()) for name in ("Cargo.lock", "Cargo.toml")]

        def after(change):
            lock, manifest = copy.deepcopy(real)
            change({package["name"]: package for package in lock["package"]}, manifest)
            return key(lock, manifest)

        def release(packages, manifest):
            manifest["workspace"]["package"]["version"] = "9.9.9"
            for package in packages.values():
                if "source" not in package and package["name"].startswith("krnl"):
                    package["version"] = "9.9.9"

        same = {"a release": release,
                "a crate only the desktop app uses": lambda packages, _: packages["tauri"].update(checksum="new")}
        new = {"a crate krnl-cloud uses": lambda packages, _: packages["axum"].update(checksum="new"),
               "a crate one of its crates uses": lambda packages, _: packages["libsqlite3-sys"].update(checksum="new"),
               "a feature": lambda _, manifest: manifest["workspace"]["dependencies"]["axum"].update(features=[]),
               "the release profile": lambda _, manifest: manifest["profile"]["release"].update(lto=False)}
        for name, change in same.items():
            with self.subTest(same=name):
                self.assertEqual(after(change), key(*real))
        for name, change in new.items():
            with self.subTest(new=name):
                self.assertNotEqual(after(change), key(*real))

    def test_the_kept_crates_come_from_the_image_build_and_leave_ours_behind(self):
        root = WORKFLOWS.parents[1]
        crates = (WORKFLOWS.parent / "ci/cloud-image-crates.Dockerfile").read_text()
        mounts = set(re.findall(r"--mount=type=cache,target=(\S+)", crates))
        self.assertEqual(mounts, {"/usr/local/cargo/registry", "/src/krnl/target"})
        self.assertLessEqual(mounts, set(re.findall(r"--mount=type=cache,target=(\S+)",
                                                    (root / "krnl/Dockerfile.cloud").read_text())))
        # The same base image, or a pull request fetches two.
        for line in ("ARG RUST_VERSION=", "FROM rust:"):
            self.assertEqual(*({found for found in text.splitlines() if found.startswith(line)} for text in (
                crates.replace(" AS base", ""), (root / "krnl/Dockerfile.cloud").read_text().replace(" AS build", ""))))
        # With --no-cache, BuildKit gives a build empty cache mounts of its own.
        self.assertNotIn("--no-cache", (WORKFLOWS / f"{self.NAME}.yml").read_text())
        # Cargo compares file times for crates in this repository, so a kept one could hide a change.
        [prune] = re.findall(r"\\\((.*?)\\\) -prune", crates)
        patterns = re.findall(r"-name '([^']+)'", prune)
        ours = [path.parent.name for folder in ("crates", "vendor") for path in (root / "krnl" / folder).glob("*/Cargo.toml")]
        self.assertIn("dbus-secret-service", ours)
        for name in ours:
            for built in (f"{name}-0123456789abcdef", f"lib{name.replace('-', '_')}-0123456789abcdef.rlib"):
                with self.subTest(built=built):
                    self.assertTrue(any(fnmatch.fnmatchcase(built, pattern) for pattern in patterns))

    def test_pr_paths(self):
        patterns = read_workflow(self.NAME)["on"]["pull_request"]["paths"]
        for path, expected in {
            "krnl/crates/krnl-cloud/src/health.rs": True,
            "krnl/Dockerfile.cloud": True,
            ".github/ci/cloud-image-crates.Dockerfile": True,
            ".github/ci/cloud-image-crates-key.py": True,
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

    def build_with(self, **exits):
        """Run the build step with stand-ins for its programs. `docker`, `npm` and `npx` give their exit codes."""
        steps = read_workflow(self.NAME)["jobs"]["image-pr"]["steps"]
        [build] = [step["run"] for step in steps if "--file krnl/Dockerfile.cloud" in step.get("run", "")]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "bin").mkdir()
            (root / "hub").mkdir()
            (root / "bin/sudo").write_text('#!/bin/sh\nexec "$@"\n')
            (root / "bin/nproc").write_text("#!/bin/sh\necho 4\n")
            for name in ("docker", "npm", "npx"):
                (root / "bin" / name).write_text(
                    f'#!/bin/sh\necho "{name} $*" | tee -a "$CALLS"\nexit {exits.get(name, 0)}\n')
            for program in (root / "bin").iterdir():
                program.chmod(0o755)
            env = {**os.environ, "PATH": f"{root / 'bin'}:{os.environ['PATH']}", "RUNNER_TEMP": temp,
                   "CALLS": str(root / "calls"), "GITHUB_SHA": "1" * 40, "IMAGE": "krnl-cloud:ci"}
            done = subprocess.run(["bash", "-e", "-c", build], cwd=root, env=env, capture_output=True, text=True)
            return done, (root / "calls").read_text().splitlines()

    def test_playwright_installs_beside_the_build_and_both_must_pass(self):
        done, calls = self.build_with()
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        for call in ("npm ci --ignore-scripts", "npx playwright install --with-deps --only-shell chromium"):
            self.assertIn(call, calls)
            self.assertIn(call, done.stdout)
        self.assertTrue(any(call.startswith("docker buildx build --load ") for call in calls))
        for failing in ("docker", "npm", "npx"):
            with self.subTest(failing=failing):
                done, _ = self.build_with(**{failing: 7})
                self.assertNotEqual(done.returncode, 0)
                # It waited for the install and printed its log, whichever failed.
                self.assertIn("npm ci --ignore-scripts", done.stdout)

    def test_the_browser_check_comes_after_the_install(self):
        steps = [step.get("run", "") for step in read_workflow(self.NAME)["jobs"]["image-pr"]["steps"]]
        installs = [i for i, run in enumerate(steps) if "playwright install" in run]
        [signin] = [i for i, run in enumerate(steps) if "cloud-device-signin.test.mjs" in run]
        self.assertEqual(len(installs), 1)
        self.assertLess(installs[0], signin)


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


def run_jobs(jobs, event, windows="", failing=(), fork=False, cancelled_at=None, outputs=None):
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
    for job, values in (outputs or {}).items():
        for output, value in values.items():
            if output not in jobs[job]["outputs"]:
                raise ValueError(f"{job} does not declare {output}")
            context[f"needs.{job}.outputs.{output}"] = value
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
        for name in sorted(WINDOWS_JOBS):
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
                    # The server's image goes out once the app has, so it does not mind what fails after.
                    after = {"server-image"} if results["publish"] == "success" else set()
                    for name in sorted(self.below(failing) - WINDOWS_JOBS - after):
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

    def test_the_server_image_takes_its_guest_after_the_release_and_only_if_it_was_published(self):
        # It holds a krnl-2404 guest for about half an hour, and the release has a dozen short jobs for that guest.
        self.assertEqual(self.jobs["server-image"]["runs-on"][-1], "krnl-2404")
        self.assertTrue(self.publishing <= self.ancestors("server-image"))
        self.assertEqual(self.below("server-image"), set())
        for failing in sorted(self.linux_and_mac - WINDOWS_JOBS):
            with self.subTest(failing=failing):
                results = run_jobs(self.jobs, "push", failing={failing})
                self.assertEqual(results["server-image"],
                                 "success" if results["publish"] == "success" else "skipped")
        self.assertEqual(run_jobs(self.jobs, "push")["server-image"], "success")
        for event in ("workflow_dispatch", "pull_request"):
            self.assertEqual(run_jobs(self.jobs, event)["server-image"], "skipped", event)
        self.assertEqual(run_jobs(self.jobs, "push", cancelled_at="publish")["server-image"], "skipped")

    def test_the_server_image_has_one_set_of_steps_and_only_a_release_publishes_it(self):
        by_hand = read_workflow("krnl-server-image")
        self.assertEqual(set(by_hand["on"]), {"workflow_dispatch"})
        self.assertEqual(by_hand["permissions"], {"contents": "read"})
        image, release = by_hand["jobs"]["image"], self.jobs["server-image"]
        self.assertNotIn("permissions", image)
        self.assertEqual(image["steps"], release["steps"])
        self.assertEqual(image["steps"][-1], {"uses": "./.github/actions/server-image"})
        self.assertEqual(by_hand["concurrency"], release["concurrency"])
        action = yaml.load((WORKFLOWS.parent / "actions/server-image/action.yml").read_text(), Loader=yaml.BaseLoader)
        pushes = [step for step in action["runs"]["steps"] if "docker push" in step.get("run", "")]
        self.assertEqual([step["if"] for step in pushes],
                         ["github.event_name == 'push' && startsWith(github.ref, 'refs/tags/app-v')"])
        for step in action["runs"]["steps"]:
            if "uses" in step:
                self.assertRegex(step["uses"], r"@[0-9a-f]{40}$")

    def test_pull_requests_run_only_their_own_jobs_and_never_a_fork_s(self):
        results = run_jobs(self.jobs, "pull_request", windows="true")
        ran = {name for name, result in results.items() if result == "success"}
        self.assertEqual(ran, {"ui-pr", "linux-pr", "update-linux-pr"})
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
        self.pr = read_workflow("windows-ci")
        self.jobs.update(self.pr["jobs"])

    def test_the_signing_check_has_its_own_hosted_runner_and_the_same_pr_paths(self):
        self.assertEqual(self.pr["permissions"], {"contents": "read"})
        self.assertEqual(set(self.pr["on"]), {"pull_request"})
        self.assertEqual(self.pr["on"]["pull_request"]["paths"],
                         read_workflow(DESKTOP)["on"]["pull_request"]["paths"] + [".github/workflows/windows-ci.yml"])
        self.assertEqual(self.pr["concurrency"]["cancel-in-progress"], "true")
        jobs = self.pr["jobs"]
        self.assertEqual(run_jobs(jobs, "pull_request"), {"windows-pr": "success"})
        self.assertEqual(run_jobs(jobs, "pull_request", fork=True), {"windows-pr": "skipped"})
        self.assertNotIn("secrets.", json.dumps(self.pr))
        self.assertEqual(jobs["windows-pr"]["runs-on"], "ubuntu-24.04")
        self.assertEqual(jobs["windows-pr"]["timeout-minutes"], "20")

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
        text += (WORKFLOWS / "windows-ci.yml").read_text()
        self.assertNotRegex(text, APT_INSTALL + r"[^\n]*\bosslsigncode\b")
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


class KrnldAppleSigningTests(unittest.TestCase):
    TAG = "github.event_name == 'push' && !github.event.deleted && startsWith(github.ref, 'refs/tags/krnld-v')"
    CHECK = WORKFLOWS.parents[1] / "krnl/tools/krnld-mac-check.sh"
    SIGNATURE = """Executable=/tmp/krnld
Identifier=krnld
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=1000 flags=0x10000(runtime) hashes=20+2 location=embedded
Authority=Developer ID Application: Example Person (TEAM123456)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=25 Dec 2026 at 09:00:00
TeamIdentifier=TEAM123456
"""

    def setUp(self):
        self.jobs = read_workflow(RUNNER)["jobs"]
        self.apple = self.jobs["apple"]

    def step(self, name, job=None):
        return next(step for step in (job or self.apple)["steps"] if step.get("name") == name)

    def test_only_a_tag_or_a_rehearsal_of_main_reaches_the_certificate(self):
        self.assertEqual(" ".join(self.apple["if"].split()),
                         "${{ !github.event.deleted && ( (github.event_name == 'push' && "
                         "startsWith(github.ref, 'refs/tags/krnld-v')) || (github.event_name == 'workflow_dispatch' && "
                         "github.ref == 'refs/heads/main') ) }}")
        for name, job in self.jobs.items():
            if name != "apple":
                self.assertNotRegex(json.dumps(job), r"secrets\.APPLE_(CERTIFICATE|API)", name)
        for name in ("releases-token", "sign", "publish", "clean-staging"):
            self.assertEqual(self.jobs[name]["if"], self.TAG, name)

    def test_its_keychain_is_the_desktop_releases_word_for_word_and_always_goes(self):
        # Both run on one Mac: each has to find and remove what the other left.
        desktop = read_workflow(DESKTOP)["jobs"]["apple"]
        for name in ("Remove stale KRNL signing keychain", "Put the Developer ID in a keychain of this job's own",
                     "Remove the keychain", "Verify the default keychain"):
            ours, theirs = self.step(name), self.step(name, desktop)
            with self.subTest(step=name):
                self.assertEqual({key: ours.get(key) for key in ("id", "env", "run")},
                                 {key: theirs.get(key) for key in ("id", "env", "run")})
        steps = self.apple["steps"]
        self.assertEqual(steps[0]["name"], "Remove stale KRNL signing keychain")
        remove = self.step("Remove the keychain")
        self.assertEqual(remove["if"], "always()")
        self.assertIn('rm -f "$RUNNER_TEMP/notary.p8" "$RUNNER_TEMP/developer-id.p12"', remove["run"])
        after = steps[steps.index(remove):]
        self.assertNotIn("secrets.", json.dumps(after))

    def test_both_are_signed_as_the_copy_in_the_app_is_and_nothing_built_runs_beside_the_key(self):
        run = self.step("Sign both and notarise them")["run"]
        self.assertIn('codesign --force --options runtime --timestamp --identifier krnld --keychain "$KC" --sign "$IDENTITY" "$krnld"', run)
        self.assertLess(run.index('[ "$team" = "$EXPECTED_TEAM" ]'), run.index('notarise "$RUNNER_TEMP/krnld.zip"'))
        self.assertNotIn("krnld-mac-check", json.dumps(self.apple))

    def test_each_archive_is_read_out_and_packed_again_around_its_own_krnld(self):
        # The two steps that need no secret, run as the job runs them, with a stand-in for each krnld.
        targets = ("aarch64-apple-darwin", "x86_64-apple-darwin")
        with tempfile.TemporaryDirectory() as root:
            for target in targets:
                source, built = Path(root, "source", target), Path(root, "built", target)
                source.mkdir(parents=True)
                built.mkdir(parents=True)
                (source / "krnld").write_text(f"built for {target}")
                subprocess.run(["tar", "--format=ustar", "-czf", str(built / f"krnld-1.2.3-{target}.tar.gz"), "-C", str(source), "krnld"],
                               env={**os.environ, "COPYFILE_DISABLE": "1"}, check=True)
            env = {**os.environ, "RUNNER_TEMP": root}
            for name in ("Read each krnld out of its archive", "Pack each again"):
                if name == "Pack each again":
                    for target in targets:
                        Path(root, "stage", target, "krnld").write_text(f"signed for {target}")
                done = subprocess.run(["bash", "-e", "-c", self.step(name)["run"]], env=env, cwd=WORKFLOWS.parents[1],
                                      capture_output=True, text=True)
                self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            for target in targets:
                self.assertEqual([path.name for path in Path(root, "signed", target).iterdir()], [f"krnld-1.2.3-{target}.tar.gz"])
                out = Path(root, f"out-{target}")
                subprocess.run(["node", "krnl/tools/krnld-archive.mjs", str(Path(root, "signed", target, f"krnld-1.2.3-{target}.tar.gz")), str(out)],
                               cwd=WORKFLOWS.parents[1], check=True, capture_output=True)
                self.assertEqual(out.read_text(), f"signed for {target}")

    def test_a_release_takes_only_the_signed_mac_archives(self):
        for name in ("sign", "publish"):
            with self.subTest(job=name):
                self.assertIn("apple", self.jobs[name]["needs"])
                self.assertNotIn("build-mac", json.dumps(self.jobs[name]))
                digests = {step["with"]["path"]: step["with"].get("digest") for step in self.jobs[name]["steps"]
                           if step.get("uses") == "./.github/actions/release-transfer"}
                self.assertEqual(digests["archives/krnld-aarch64-apple-darwin"], "${{ needs.apple.outputs.arm64 }}")
                self.assertEqual(digests["archives/krnld-x86_64-apple-darwin"], "${{ needs.apple.outputs.intel }}")

    def test_the_mac_runs_check_the_signed_archive_wherever_one_is_signed(self):
        for name, digest, output, build in (
            ("check-mac-arm64", "CHECK_DIGEST_ARM64", "arm64", "build-mac-arm64"),
            ("check-mac-intel", "CHECK_DIGEST_X64", "intel", "build-mac-intel"),
        ):
            job = self.jobs[name]
            with self.subTest(job=name):
                self.assertEqual(job["needs"], [build, "apple"])
                self.assertEqual(job["env"][digest], f"${{{{ needs.apple.outputs.{output} || needs.{build}.outputs.archive }}}}")
                self.assertEqual(job["env"]["CHECK_SIGNED"], "${{ github.event_name == 'push' || github.ref == 'refs/heads/main' }}")
                step = self.step("Check the Mac signature and the link to the app", job)
                self.assertEqual(step["if"], "env.CHECK_SIGNED == 'true'")
                self.assertIn('krnld-mac-check.sh "$RUNNER_TEMP/check-archives/$CHECK_TARGETS/unpacked/krnld" "$EXPECTED_TEAM"', step["run"])
                names = [step.get("name") for step in job["steps"]]
                self.assertLess(names.index("Unpack it and run krnld"), names.index(step["name"]))

    def check(self, signature=SIGNATURE, app="studio.krnl.os", verifies=True, team="TEAM123456"):
        """The check's answer for a krnld with this signature that writes a login service naming `app`."""
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            (root / "signature").write_text(signature)
            tools = {
                "codesign": f'[ "$1" = --verify ] && exit {0 if verifies else 1}\ncat "{root}/signature" >&2',
                "plutil": 'app=$(cat "$6"); [ -n "$app" ] && echo "$app"',
                "krnld": f'[ "$1 $2" = "service install" ] && launchctl print user/1 && mkdir -p "$HOME/Library/LaunchAgents" &&'
                         f' printf %s "{app}" > "$HOME/Library/LaunchAgents/studio.krnl.krnld.plist"\n'
                         'launchctl print gui/1/studio.krnl.krnld; [ $? = 113 ] || exit 0\nlaunchctl bootstrap gui/1 it',
            }
            for name, body in tools.items():
                (root / name).write_text(f"#!/bin/sh\n{body}\n")
                (root / name).chmod(0o755)
            env = {"PATH": f"{root}:/usr/bin:/bin"}
            done = subprocess.run(["bash", str(self.CHECK), str(root / "krnld"), team], env=env, capture_output=True, text=True)
            return done.returncode, done.stdout + done.stderr

    def test_the_mac_check_cannot_reach_the_macs_own_launchd(self):
        # It runs krnld on the release Mac with a stand-in launchctl first on the PATH, so krnld must look it up there.
        for path in (WORKFLOWS.parents[1] / "krnl/crates/krnld/src").rglob("*.rs"):
            self.assertNotIn("bin/launchctl", path.read_text(), path.name)

    def test_the_mac_check_takes_a_signed_krnld_that_names_the_app(self):
        code, said = self.check()
        self.assertEqual(code, 0, said)
        self.assertNotIn("TEAM123456", said)

    def test_the_mac_check_refuses_any_other(self):
        adhoc = "Identifier=krnld-a675d6a5ce343a95\nCodeDirectory v=20400 size=1 flags=0x20002(adhoc,linker-signed) hashes=1+0\nSignature=adhoc\nTeamIdentifier=not set\n"
        for why, answer in {
            "no signature codesign accepts": self.check(verifies=False),
            "not signed with a Developer ID": self.check(adhoc),
            "signed by another team": self.check(self.SIGNATURE.replace("TeamIdentifier=TEAM123456", "TeamIdentifier=OTHER12345")),
            "not krnld": self.check(self.SIGNATURE.replace("Identifier=krnld", "Identifier=krnld-1")),
            "without the hardened runtime": self.check(self.SIGNATURE.replace("0x10000(runtime)", "0x0(none)")),
            "no secure timestamp": self.check(self.SIGNATURE.replace("Timestamp=", "Signed Time=")),
            "does not name the KRNL OS app": self.check(app=""),
            "without the expected Apple team": self.check(team=""),
        }.items():
            with self.subTest(why=why):
                self.assertEqual(answer[0], 1, answer[1])
                self.assertIn(why, answer[1])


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


class LaterTests(unittest.TestCase):
    SCRIPT = WORKFLOWS.parent / "ci/later.sh"

    def test_a_job_waits_for_all_it_starts_before_it_is_needed(self):
        found = {}
        for file in sorted(WORKFLOWS.glob("*.yml")):
            for name, job in read_workflow(file.stem)["jobs"].items():
                commands = [step.get("run", "") for step in job.get("steps", [])]
                uses = [(i, *use) for i, run in enumerate(commands) for use in re.findall(r"later\.sh (start|finish) (\S+)", run)]
                started = {what: i for i, verb, what in uses if verb == "start"}
                finished = {what: i for i, verb, what in uses if verb == "finish"}
                self.assertEqual(started.keys(), finished.keys(), f"{file.name}: {name}")
                for what in started:
                    self.assertLess(started[what], finished[what])
                    # A condition could skip the wait, and with it the failure.
                    self.assertNotIn("if", job["steps"][finished[what]])
                if started:
                    found[file.stem, name] = commands, finished
        self.assertEqual(set(found), {(SMOKE, "linux")})
        commands, finished = found[SMOKE, "linux"]
        app = next(i for i, run in enumerate(commands) if "cargo build -p krnl-desktop" in run)
        self.assertEqual(set(finished), {"packages", "ui"})
        self.assertLess(max(finished.values()), app)

    @unittest.skipUnless(shutil.which("flock"), "later.sh needs flock, which Linux has")
    def test_later(self):
        with tempfile.TemporaryDirectory() as root:
            def later(*args):
                # The limit only ends a deadlock.
                return subprocess.run(["bash", str(self.SCRIPT), *args], env={**os.environ, "RUNNER_TEMP": root}, cwd=root,
                                      capture_output=True, text=True, timeout=60)

            os.mkfifo(Path(root) / "go")
            self.assertEqual(later("start", "good", "cat go; echo done; echo problem >&2").returncode, 0)
            # It is still running: it waits for this line. And finish waits for it.
            (Path(root) / "go").write_text("went\n")
            good = later("finish", "good")
            self.assertEqual(good.returncode, 0, good.stderr)
            self.assertEqual(good.stdout.splitlines()[-4:-1], ["went", "done", "problem"])

            for name, command in {"bad": "echo why; exit 3", "killed": "echo why; kill -9 $PPID"}.items():
                with self.subTest(name=name):
                    self.assertEqual(later("start", name, command).returncode, 0)
                    done = later("finish", name)
                    self.assertEqual(done.returncode, 1)
                    self.assertIn("why", done.stdout)
                    self.assertIn(f"::error::{name} failed", done.stdout)

            self.assertEqual(later("start", "good", "true").returncode, 1)
            self.assertEqual(later("finish", "missing").returncode, 1)
            self.assertEqual(later("start", "good").returncode, 2)


if __name__ == "__main__":
    unittest.main()
