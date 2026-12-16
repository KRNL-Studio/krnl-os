"""ci-runner.py registers each Linux guest for one job and removes the registration once the guest is gone.

GitHub and QEMU are fakes here. What only the workstation can show (a guest booting, its runner
taking a job) is in runner/README.md.
"""

import base64
import contextlib
import email.message
import http.client
import importlib.util
import io
import json
import re
import shutil
import signal
import subprocess
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace

RUNNER = Path(__file__).resolve().with_name("runner")
SLUG = "KRNL-Studio/krnl-os"


LOADED = []


def load():
    """A fresh copy of the module, whose globals each test may change.

    The module object is kept, since Python clears a module's globals when the module goes away.
    """
    spec = importlib.util.spec_from_file_location(f"ci_runner_{len(LOADED)}", RUNNER / "ci-runner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    LOADED.append(module)
    return vars(module)


def b64(value):
    return base64.b64encode(value if isinstance(value, bytes) else value.encode()).decode()


class FakeGitHub:
    """GitHub's self-hosted runner endpoints for one repository."""

    def __init__(self, error):
        self.error = error
        self.runners = {}
        self.calls = []
        self.failures = []  # errors to raise, in order, before answering
        self.next_id = 100

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if self.failures:
            raise self.failures.pop(0)
        base = f"/repos/{SLUG}/actions/runners"
        if method == "POST" and path == f"{base}/generate-jitconfig":
            if any(runner["name"] == body["name"] for runner in self.runners.values()):
                raise self.error(409, "GitHub answered 409")
            self.next_id += 1
            runner = {"id": self.next_id, "name": body["name"], "status": "offline", "busy": False,
                      "labels": [{"name": label} for label in body["labels"]]}
            self.runners[runner["id"]] = runner
            files = {".runner": b64(json.dumps({"agentId": runner["id"], "agentName": body["name"],
                                                "ephemeral": True, "DisableUpdate": False})),
                     ".credentials": b64("{}"), ".credentials_rsaparams": b64("{}")}
            return {"runner": dict(runner), "encoded_jit_config": b64(json.dumps(files))}
        if method == "GET" and path.startswith(f"{base}?"):
            query = dict(part.split("=") for part in path.split("?", 1)[1].split("&"))
            size, page = int(query["per_page"]), int(query["page"])
            listed = list(self.runners.values())
            return {"total_count": len(listed), "runners": [dict(r) for r in listed[(page - 1) * size: page * size]]}
        if method == "DELETE" and path.startswith(f"{base}/"):
            runner_id = int(path.rsplit("/", 1)[1])
            if runner_id not in self.runners:
                raise self.error(404, "GitHub answered 404")
            if self.runners[runner_id]["busy"]:
                raise self.error(422, "GitHub answered 422")
            del self.runners[runner_id]
            return None
        raise AssertionError(f"unexpected call {method} {path}")

    def named(self, pattern):
        return [runner for runner in self.runners.values() if re.fullmatch(pattern, runner["name"])]


class Case(unittest.TestCase):
    def setUp(self):
        self.g = load()
        self.github = FakeGitHub(self.g["GitHubError"])
        self.slept = []
        self.output = io.StringIO()
        stderr = contextlib.redirect_stderr(self.output)
        stdout = contextlib.redirect_stdout(self.output)
        stderr.__enter__()
        stdout.__enter__()
        self.addCleanup(stderr.__exit__, None, None, None)
        self.addCleanup(stdout.__exit__, None, None, None)

    def registrar(self, name="2404", stopping=lambda: False):
        return self.g["Registrar"](name, self.github, sleep=self.slept.append, clock=lambda: 1_765_000_000,
                                   stopping=stopping)


class RegistrationTests(Case):
    def test_each_guest_is_registered_with_its_own_labels_for_one_job(self):
        expected = {
            "2204": ["self-hosted", "Linux", "X64", "krnl-2204", "krnl-linux"],
            "2404": ["self-hosted", "Linux", "X64", "krnl-2404", "krnl-linux"],
            "2604": ["self-hosted", "Linux", "X64", "krnl-2604", "krnl-linux"],
            # Not krnl-linux: a job that asks for any Linux guest never lands on the release guest.
            "release": ["self-hosted", "Linux", "X64", "krnl-release"],
        }
        for name, labels in expected.items():
            with self.subTest(name=name):
                runner_id, config = self.registrar(name).create()
                method, path, body = self.github.calls[-1]
                self.assertEqual((method, path), ("POST", f"/repos/{SLUG}/actions/runners/generate-jitconfig"))
                self.assertEqual(body["labels"], labels)
                self.assertEqual(body["runner_group_id"], 1)
                self.assertEqual(body["work_folder"], "_work")
                self.assertRegex(body["name"], rf"^krnl-{name}-1765000000-[0-9a-f]{{6}}$")
                self.assertEqual(self.github.runners[runner_id]["name"], body["name"])
                files = json.loads(base64.b64decode(config))
                self.assertEqual(sorted(files), [".credentials", ".credentials_rsaparams", ".runner"])

    def test_the_registration_keeps_the_image_s_runner_version(self):
        _, config = self.registrar().create()
        settings = json.loads(base64.b64decode(json.loads(base64.b64decode(config))[".runner"]))
        self.assertIs(settings["disableUpdate"], True)
        self.assertNotIn("DisableUpdate", settings)
        self.assertIs(settings["ephemeral"], True)

    def test_a_registration_it_cannot_read_is_passed_on_unchanged(self):
        without_updates = self.g["without_updates"]
        for config in ("not base64!", b64("not json"), b64(json.dumps({".credentials": "e30="})),
                       b64(json.dumps({".runner": b64("[1]")}))):
            with self.subTest(config=config):
                self.assertEqual(without_updates(config), config)

    def test_a_taken_name_is_tried_again_with_another(self):
        self.github.failures.append(self.g["GitHubError"](409, "GitHub answered 409"))
        runner_id, _ = self.registrar().create()
        self.assertIn(runner_id, self.github.runners)
        self.assertEqual(len(self.github.calls), 2)
        self.assertEqual(self.slept, [])

    def test_while_github_cannot_be_reached_it_waits_and_tries_again(self):
        error = self.g["GitHubError"]
        self.github.failures += [error(None, "GitHub could not be reached"), error(502, "GitHub answered 502")]
        runner_id, _ = self.registrar().create()
        self.assertIn(runner_id, self.github.runners)
        self.assertEqual(self.slept, [5, 10])

    def test_it_gives_up_after_a_few_tries_and_says_why(self):
        error = self.g["GitHubError"]
        tries = self.g["REGISTER_TRIES"]
        self.github.failures += [error(None, "GitHub could not be reached for POST")] * tries
        with self.assertRaisesRegex(RuntimeError, "could not register a runner after 5 tries: GitHub could not be reached"):
            self.registrar().create()
        self.assertEqual(len(self.github.calls), tries)
        self.assertEqual(self.slept, [5, 10, 20, 40])
        self.assertEqual(self.github.runners, {})

    def test_a_token_without_the_permission_fails_after_one_wait(self):
        for status in (401, 403, 404):
            with self.subTest(status=status):
                self.github.calls.clear()
                self.github.failures.append(self.g["GitHubError"](status, f"GitHub answered {status}"))
                with self.assertRaisesRegex(RuntimeError, "Administration: Read and write"):
                    self.registrar().create()
                self.assertEqual(len(self.github.calls), 1)
        # One try, then a wait a stop cuts short, so the service does not ask every 12 seconds.
        self.assertEqual(self.slept, [self.g["REFUSED_WAIT"]] * 3)

    def test_a_rate_limit_is_waited_out_not_taken_for_a_missing_permission(self):
        for status, wait in ((403, 7), (429, None), (403, 10_000), (429, -3)):
            with self.subTest(status=status, wait=wait):
                self.github.failures.append(self.g["GitHubError"](status, "rate limit", limited=True, wait=wait))
                runner_id, _ = self.registrar().create()
                self.assertIn(runner_id, self.github.runners)
        # As long as GitHub asked, a minute when it did not say, never more than LIMIT_WAIT_MAX.
        self.assertEqual(self.slept, [7, 60, self.g["LIMIT_WAIT_MAX"], 1])

    def test_settings_github_refuses_are_not_asked_for_again_at_once(self):
        self.github.failures.append(self.g["GitHubError"](422, "GitHub answered 422"))
        with self.assertRaisesRegex(RuntimeError, "refused the runner's settings"):
            self.registrar().create()
        self.assertEqual(self.slept, [self.g["REFUSED_WAIT"]])

    def test_stopping_the_service_ends_the_tries(self):
        stopping = []
        self.github.failures.append(self.g["GitHubError"](None, "GitHub could not be reached"))
        registrar = self.registrar(stopping=lambda: bool(stopping))
        registrar.sleep = lambda seconds: stopping.append(seconds)
        with self.assertRaisesRegex(RuntimeError, "stopping"):
            registrar.create()
        self.assertEqual(len(self.github.calls), 1)

    def test_an_unexpected_reply_is_refused(self):
        registrar = self.registrar()
        for reply in (None, {}, {"runner": {"id": "1"}, "encoded_jit_config": "x"}, {"runner": {"id": 1}}):
            with self.subTest(reply=reply):
                registrar.api = lambda *args, reply=reply: reply
                with self.assertRaisesRegex(RuntimeError, "not what was expected"):
                    registrar.create()


class RemovalTests(Case):
    def test_removing_a_runner_github_already_removed_is_quiet(self):
        self.registrar().remove(999)
        self.assertEqual(self.output.getvalue(), "")

    def test_a_removal_that_fails_never_stops_the_service(self):
        registrar = self.registrar()
        runner_id, _ = registrar.create()
        self.github.runners[runner_id]["busy"] = True
        registrar.remove(runner_id)
        self.github.failures.append(self.g["GitHubError"](None, "GitHub could not be reached"))
        registrar.remove(runner_id)
        self.assertIn(runner_id, self.github.runners)
        self.assertIn("could not remove runner", self.output.getvalue())

    def test_sweep_removes_only_this_guest_s_offline_registrations(self):
        def add(name, status="offline", busy=False):
            self.github.next_id += 1
            self.github.runners[self.github.next_id] = {"id": self.github.next_id, "name": name,
                                                        "status": status, "busy": busy}
            return self.github.next_id

        stale = add("krnl-2404-1764000000-a1b2c3")
        online = add("krnl-2404-1764000001-a1b2c4", status="online")
        busy = add("krnl-2404-1764000002-a1b2c5", busy=True)
        others = [add("krnl-release-1764000003-a1b2c6"), add("krnl-2604-1764000004-a1b2c7"),
                  add("krnl-2404-rog"), add("krnl-mac"), add("krnl-2404-1764000005-a1b2c8-x")]
        self.registrar().sweep()
        self.assertNotIn(stale, self.github.runners)
        for kept in (online, busy, *others):
            self.assertIn(kept, self.github.runners)

    def test_sweep_reads_every_page(self):
        for number in range(150):
            self.github.runners[number] = {"id": number, "name": f"krnl-mac-{number}", "status": "online",
                                           "busy": False}
        self.github.runners[150] = {"id": 150, "name": "krnl-2404-1764000000-abcdef",
                                    "status": "offline", "busy": False}
        self.registrar().sweep()
        self.assertNotIn(150, self.github.runners)
        pages = [path for method, path, _ in self.github.calls if method == "GET"]
        self.assertEqual(len(pages), 2)

    def test_sweep_never_stops_the_service(self):
        self.github.failures.append(self.g["GitHubError"](None, "GitHub could not be reached"))
        self.registrar().sweep()
        registrar = self.registrar()
        registrar.api = lambda *args: {"runners": "no"}
        registrar.sweep()
        self.assertIn("could not list old registrations", self.output.getvalue())


class TokenTests(Case):
    def setUp(self):
        super().setUp()
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.path = self.dir / "github-token"

    def test_no_token_fails_closed_and_says_what_is_needed(self):
        with self.assertRaisesRegex(RuntimeError, "Administration: Read and write"):
            self.g["read_token"](self.path)

    def test_a_token_others_can_read_is_refused(self):
        self.path.write_text("github_pat_x\n")
        for mode in (0o644, 0o640, 0o604):
            with self.subTest(mode=oct(mode)):
                self.path.chmod(mode)
                with self.assertRaisesRegex(RuntimeError, "chmod 600"):
                    self.g["read_token"](self.path)
        self.path.chmod(0o600)
        self.assertEqual(self.g["read_token"](self.path), "github_pat_x")

    def test_the_file_holds_one_token(self):
        for text in ("", "\n", "one two\n", "one\ntwo\n"):
            with self.subTest(text=text):
                self.path.write_text(text)
                self.path.chmod(0o600)
                with self.assertRaisesRegex(RuntimeError, "one GitHub token"):
                    self.g["read_token"](self.path)

    def test_the_api_sends_the_token_and_never_repeats_it(self):
        seen = []

        def opener(request, timeout):
            seen.append(request)
            if request.get_method() == "DELETE":
                raise urllib.error.HTTPError(request.full_url, 422, "Unprocessable", {}, io.BytesIO(b"{}"))
            if request.get_method() == "GET":
                raise urllib.error.URLError("no route to host")
            return io.BytesIO(json.dumps({"ok": True}).encode())

        api = self.g["github_api"]("secret-token-value", opener=opener)
        self.assertEqual(api("POST", "/x", {"a": 1}), {"ok": True})
        self.assertEqual(seen[0].get_header("Authorization"), "Bearer secret-token-value")
        self.assertEqual(json.loads(seen[0].data), {"a": 1})
        self.assertTrue(seen[0].full_url.startswith("https://api.github.com/"))
        with self.assertRaises(self.g["GitHubError"]) as refused:
            api("DELETE", "/x")
        self.assertEqual(refused.exception.status, 422)
        with self.assertRaises(self.g["GitHubError"]) as unreachable:
            api("GET", "/x")
        self.assertIsNone(unreachable.exception.status)
        for error in (refused.exception, unreachable.exception):
            self.assertNotIn("secret-token-value", str(error))
            self.assertTrue(error.__suppress_context__)


    def test_a_rate_limit_answer_is_told_apart_from_a_refusal(self):
        def answer(status, headers, body=b"{}"):
            message = email.message.Message()  # as urllib gives them: names in any case
            for name, value in headers.items():
                message[name] = value

            def opener(request, timeout):
                raise urllib.error.HTTPError(request.full_url, status, "x", message, io.BytesIO(body))
            return self.g["github_api"]("t", opener=opener, clock=lambda: 1_765_000_000)

        secondary = b'{"message": "You have exceeded a secondary rate limit."}'
        for status, headers, body, limited, wait in (
                (403, {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1765000120"}, b"{}", True, 120),
                (403, {"Retry-After": "60"}, b"{}", True, 60),
                (429, {}, b"{}", True, None),
                (403, {}, secondary, True, None),
                (403, {"X-RateLimit-Remaining": "4999"}, b'{"message": "Resource not accessible"}', False, None),
                (403, {}, b"{}", False, None)):
            with self.subTest(status=status, headers=headers, body=body):
                with self.assertRaises(self.g["GitHubError"]) as caught:
                    answer(status, headers, body)("POST", "/x", {})
                self.assertEqual((caught.exception.status, caught.exception.limited, caught.exception.wait),
                                 (status, limited, wait))

    def test_a_reply_cut_short_is_an_unreachable_github(self):
        def opener(request, timeout):
            raise http.client.IncompleteRead(b"{")

        with self.assertRaises(self.g["GitHubError"]) as caught:
            self.g["github_api"]("t", opener=opener)("GET", "/x")
        self.assertIsNone(caught.exception.status)


class CheckTokenTests(Case):
    def test_it_lists_registers_and_removes_a_runner(self):
        self.g["check_token"](self.github)
        self.assertEqual([method for method, _, _ in self.github.calls], ["GET", "POST", "DELETE"])
        self.assertEqual(self.github.calls[1][2]["labels"], ["krnl-token-check"])
        self.assertEqual(self.github.runners, {})
        self.assertIn("can list, register and remove", self.output.getvalue())

    def test_a_token_that_can_only_read_is_refused(self):
        original = self.github.__call__

        def read_only(method, path, body=None):
            if method != "GET":
                raise self.g["GitHubError"](403, "GitHub answered 403")
            return original(method, path, body)

        with self.assertRaisesRegex(RuntimeError, "can list runners but not register one"):
            self.g["check_token"](read_only)


class FakeQemu:
    """Stands in for one QEMU process."""

    def __init__(self, started, argv, **options):
        self.argv = argv
        self.returncode = None
        self.stdout = io.BytesIO(b"guest console\n")
        started.append(self)

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        return self.returncode

    def terminate(self):
        if self.returncode is None:
            self.returncode = -15

    kill = terminate


class GuestTests(Case):
    def setUp(self):
        super().setUp()
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        g = self.g
        g["ROOT"], g["VOLUME"], g["CONTROL"], g["LOGS"] = (self.dir, self.dir / "vol", self.dir / "control",
                                                            self.dir / "logs")
        for folder in ("vol/images", "vol/staging", "vol/cache", "control"):
            (self.dir / folder).mkdir(parents=True)
        for image in g["IMAGES"]:
            (self.dir / f"vol/images/ubuntu-{image}.qcow2").write_bytes(b"image")
            (self.dir / f"vol/images/ubuntu-{image}.ready").write_text("ready\n")
        for name in ("2404", "release"):
            (self.dir / f"vol/cache/ubuntu-{name}.img").write_bytes(b"cache")
        g["require_volume"] = lambda **options: None
        g["ready_to_listen"] = lambda: None
        self.commands = []
        self.seeded = {}
        self.started = []

        def run(*args, **options):
            self.commands.append([str(arg) for arg in args])
            if args[0] == "xorriso":
                for graft in args:
                    if isinstance(graft, str) and graft.startswith("jit-config="):
                        self.seeded["jit"] = Path(graft.split("=", 1)[1]).read_text()
                    if isinstance(graft, str) and graft.startswith("user-data="):
                        self.seeded["cloud"] = Path(graft.split("=", 1)[1]).read_text()
                self.seeded["grafts"] = [str(arg).split("=", 1)[0] for arg in args if "=" in str(arg)]

        g["run"] = run
        g["subprocess"] = SimpleNamespace(
            Popen=lambda argv, **options: FakeQemu(self.started, argv, **options), PIPE=subprocess.PIPE,
            DEVNULL=subprocess.DEVNULL, TimeoutExpired=subprocess.TimeoutExpired,
            CalledProcessError=subprocess.CalledProcessError, run=subprocess.run)

    def drives(self, argv):
        return [argv[i + 1] for i, arg in enumerate(argv) if arg == "-drive"]

    def test_a_guest_gets_a_registration_for_one_job_and_it_is_removed_after(self):
        registrar = self.registrar()
        with self.g["guest"]("2404", registrar=registrar) as (process, p):
            [runner] = self.github.runners.values()
            # The registration reached the guest's seed, and no other copy stays on the host.
            files = json.loads(base64.b64decode(self.seeded["jit"]))
            self.assertEqual(json.loads(base64.b64decode(files[".runner"]))["agentId"], runner["id"])
            self.assertFalse(p["jit"].exists())
            self.assertNotIn("runner-state.tar", self.seeded["grafts"])
            self.assertIn("jit-config", self.seeded["grafts"])
            role = re.search(r"krnl-ci-role\n.*\n.*\n    content: (\S+)", self.seeded["cloud"]).group(1)
            self.assertEqual(base64.b64decode(role), b"build\n")
            process.returncode = 0  # the job ran and the guest powered off
        self.assertEqual(self.github.runners, {})
        self.assertEqual([path.name for path in (self.dir / "vol/staging").iterdir()], [])

    def test_a_guest_that_dies_mid_job_has_its_registration_removed_later(self):
        registrar = self.registrar()
        with self.g["guest"]("2404", registrar=registrar) as (process, p):
            [runner] = self.github.runners.values()
            runner["busy"] = True  # GitHub refuses to remove a runner it thinks is still on a job
            process.returncode = 1
        self.assertEqual(list(self.github.runners), [runner["id"]])
        runner["busy"] = False  # GitHub gave up on the job
        with self.g["guest"]("2404", registrar=registrar) as (process, p):
            self.assertNotIn(runner["id"], self.github.runners)
            self.assertEqual(len(self.github.runners), 1)
        self.assertEqual(self.github.runners, {})

    def test_a_registration_left_when_github_could_not_be_reached_is_removed_later(self):
        registrar = self.registrar()
        with self.g["guest"]("2604", registrar=registrar) as (process, p):
            [runner] = self.github.runners.values()
            error = self.g["GitHubError"](None, "GitHub could not be reached")
            self.github.failures += [error, error]  # both the removal and the sweep fail
        self.assertIn(runner["id"], self.github.runners)
        with self.g["guest"]("2604", registrar=registrar):
            self.assertNotIn(runner["id"], self.github.runners)

    def test_no_guest_starts_without_a_registration(self):
        refused = self.g["GitHubError"](403, "GitHub answered 403")
        self.github.failures += [refused, refused]  # the sweep's list, then the registration
        with self.assertRaisesRegex(RuntimeError, "Administration"):
            with self.g["guest"]("2404", registrar=self.registrar()):
                self.fail("the guest started")
        self.assertEqual(self.started, [])
        self.assertEqual(self.github.runners, {})
        self.assertEqual([path.name for path in (self.dir / "vol/staging").iterdir()], [])

    def test_a_guest_this_computer_cannot_start_is_never_registered(self):
        def not_ready():
            raise RuntimeError("/dev/kvm is not available to this user")

        self.g["ready_to_listen"] = not_ready
        with self.assertRaisesRegex(RuntimeError, "/dev/kvm"):
            with self.g["guest"]("2404", registrar=self.registrar()):
                self.fail("the guest started")
        self.assertEqual(self.github.calls, [])
        self.assertEqual(self.started, [])

    def test_a_stop_removes_the_registration_and_leaves_the_sweep_to_the_next_start(self):
        stopping = []
        registrar = self.registrar(stopping=lambda: bool(stopping))
        with self.g["guest"]("2404", registrar=registrar):
            stopping.append(True)
            self.github.calls.clear()
        self.assertEqual([method for method, _, _ in self.github.calls], ["DELETE"])
        self.assertEqual(self.github.runners, {})

    def test_the_release_guest_boots_24_04_with_no_cache_disk(self):
        with self.g["guest"]("release", registrar=self.registrar("release")):
            [qemu] = self.started
            drives = self.drives(qemu.argv)
            self.assertFalse(any("/cache/" in drive for drive in drives), drives)
            self.assertEqual(qemu.argv[qemu.argv.index("-m") + 1], "4096")
            create = next(command for command in self.commands if command[0] == "qemu-img")
            self.assertEqual(create[create.index("-b") + 1], str(self.dir / "vol/images/ubuntu-2404.qcow2"))
            role = re.search(r"krnl-ci-role\n.*\n.*\n    content: (\S+)", self.seeded["cloud"]).group(1)
            self.assertEqual(base64.b64decode(role), b"release\n")
        self.assertNotIn("release", self.g["CACHE_GIB"])
        self.assertIsNone(self.g["paths"]("release")["cache"])

    def test_a_build_guest_keeps_its_cache_disk(self):
        with self.g["guest"]("2404", registrar=self.registrar()):
            [qemu] = self.started
            self.assertIn(f"file={self.dir}/vol/cache/ubuntu-2404.img,if=virtio,format=raw,cache=writeback",
                          self.drives(qemu.argv))

    def test_two_guests_start_at_once_and_the_image_waits_for_both(self):
        with self.g["guest"]("2404", registrar=self.registrar("2404")):
            with self.g["guest"]("release", registrar=self.registrar("release")):
                names = sorted(runner["name"].split("-")[1] for runner in self.github.runners.values())
                self.assertEqual(names, ["2404", "release"])
                with self.assertRaisesRegex(RuntimeError, "krnl-2404 is in use"):
                    with self.g["guest"]("2404", registrar=self.registrar("2404")):
                        pass
            with self.assertRaisesRegex(RuntimeError, "in use"):
                with self.g["guest"]("2404", maintenance=True):
                    pass
        with self.g["guest"]("release", registrar=self.registrar("release")):
            with self.assertRaisesRegex(RuntimeError, "Ubuntu 2404's image"):
                with self.g["guest"]("2404", maintenance=True):
                    pass
        self.assertEqual(self.github.runners, {})

    def test_serve_runs_one_guest_and_leaves_no_registration(self):
        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        original = self.g["subprocess"].Popen

        def popen(argv, **options):
            qemu = original(argv, **options)
            qemu.returncode = 0  # the guest ran its job and powered off
            return qemu

        self.g["subprocess"].Popen = popen
        self.g["serve"]("2204", api=self.github)
        self.assertEqual(len(self.started), 1)
        self.assertEqual(self.github.runners, {})
        posts = [body for method, _, body in self.github.calls if method == "POST"]
        self.assertEqual(posts[0]["labels"][-2:], ["krnl-2204", "krnl-linux"])


class BootstrapTests(unittest.TestCase):
    """What each guest does with its seed at boot."""

    bootstrap = load()["BOOTSTRAP"]

    def test_no_long_lived_registration_enters_a_guest(self):
        self.assertNotIn(".credentials", self.bootstrap)
        self.assertNotIn("runner-state.tar", self.bootstrap)
        self.assertNotIn("def register", (RUNNER / "ci-runner.py").read_text())

    def test_the_listener_takes_the_registration_and_removes_it(self):
        listen = self.bootstrap.split("cat > /usr/local/lib/krnl-ci/listen-once <<'EOF'\n", 1)[1].split("\nEOF\n", 1)[0]
        self.assertIn("ACTIONS_RUNNER_INPUT_JITCONFIG=$(cat /run/krnl-ci-jit/config)", listen)
        self.assertLess(listen.index("rm -f /run/krnl-ci-jit/config"), listen.index("exec ./run.sh"))
        self.assertNotIn("--once", listen)
        self.assertIn("ExecStart=\nExecStart=/usr/local/lib/krnl-ci/listen-once", self.bootstrap)
        self.assertIn("install -o ci -g ci -m 600 /run/krnl-ci-seed/jit-config /run/krnl-ci-jit/config",
                      self.bootstrap)

    def test_the_role_is_checked_before_the_runner_starts_and_only_a_build_guest_mounts_a_cache(self):
        start = self.bootstrap.index("start krnl-actions-runner.service")
        self.assertLess(self.bootstrap.index('case "$role" in'), start)
        self.assertIn('if [ "$role" = build ]; then\n  cache_disk ||', self.bootstrap)
        self.assertLess(self.bootstrap.index("drop-cache.sh <<'EOF'"), start)

    def test_a_guest_that_cannot_start_its_runner_switches_itself_off(self):
        lines = self.bootstrap.split("\n")
        self.assertEqual(lines[1], "set -eu")
        self.assertTrue(lines[4].startswith("trap '"), lines[4])
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp) / "systemctl"
            calls = Path(tmp) / "calls"
            stub.write_text(f"#!/bin/sh\necho \"$*\" >> '{calls}'\n")
            stub.chmod(0o755)
            env = {"PATH": f"{tmp}:/usr/bin:/bin"}
            for step, code, powered_off in (("value=$(false)", 1, True), ("false", 1, True), ("true", 0, False)):
                with self.subTest(step=step):
                    calls.unlink(missing_ok=True)
                    script = "\n".join([*lines[:5], step, ""])
                    result = subprocess.run(["sh", "-c", script], env=env, capture_output=True, text=True)
                    self.assertEqual(result.returncode, code)
                    self.assertEqual(calls.read_text() if calls.exists() else "",
                                     "poweroff --force --force\n" if powered_off else "")

    def test_the_kept_runner_log_holds_no_registration(self):
        script = self.bootstrap.split("poweroff-after-job.sh <<'EOF'\n", 1)[1].split("\nEOF\n", 1)[0]
        self.assertNotIn("cp /opt/actions-runner/_diag", script)
        self.assertIn("grep -iv 'jitconfig'", script)

    def test_setting_the_cache_aside_checks_nothing_of_it_is_left(self):
        script = self.bootstrap.split("drop-cache.sh <<'EOF'\n", 1)[1].split("\nEOF\n", 1)[0]
        self.assertIn('while mountpoint -q "$dir"; do umount "$dir"; done', script)
        self.assertIn("findmnt -rn -S LABEL=KRNLCACHE", script)

    def test_the_target_starts_every_guest(self):
        wants = (RUNNER / "krnl-ci.target").read_text().split("Wants=", 1)[1].split("\n", 1)[0].split()
        self.assertEqual(wants, [f"krnl-ci-vm@{name}.service" for name in load()["GUESTS"]])

    def test_the_bootstrap_is_valid_shell(self):
        result = subprocess.run(["sh", "-n"], input=self.bootstrap, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
