"""H1 process handling and the production sync-control client."""

from contextlib import contextmanager, redirect_stdout
from io import StringIO
import http.client
import json
from pathlib import Path
import runpy
import secrets
import shlex
import tempfile
import time
import traceback

from profile_state import ProfileState, caught_up

TOOLS = Path(__file__).resolve().parents[1]
LIFECYCLE = runpy.run_path(str(TOOLS / "sync-lifecycle-acceptance.py"))
H1 = LIFECYCLE["h1"]
HOST = runpy.run_path(str(TOOLS / "sync-host-acceptance.py"))


class Blocked(Exception):
    pass


class Failure(AssertionError):
    pass


def require(condition, message):
    if not condition:
        raise Failure(message)


class ControlError(Failure):
    def __init__(self, core, action, status, code):
        self.status = status
        self.code = code
        super().__init__(f"{core.name} POST /api/sync {action} returned HTTP {status} ({code})")


def control(core, action, *, timeout=None, **args):
    """Read only an error code on refusal. Keep opaque artifacts out of diagnostics."""
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=timeout or core._timeout)
    try:
        connection.request(
            "POST", "/api/sync", json.dumps({"action": action, **args}, allow_nan=False),
            {"Authorization": f"Bearer {core._token}", "Content-Type": "application/json"},
        )
        with connection.getresponse() as response:
            result = json.loads(response.read())
            if response.status != 200:
                raise ControlError(core, action, response.status, result.get("error", "unknown"))
            return result
    finally:
        connection.close()


def refused(core, action, status, code, **args):
    try:
        control(core, action, **args)
    except ControlError as error:
        require((error.status, error.code) == (status, code), f"expected HTTP {status} {code}, got {error}")
    else:
        raise Failure(f"{core.name} POST /api/sync {action} accepted a request that should return {code}")


def eventually(description, sample, timeout, retry=(), *, interval=0.1):
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise Failure(f"timed out waiting for {description}")
        try:
            value = sample(remaining)
            if value:
                return value
        except retry:
            pass
        time.sleep(min(interval, remaining))


def status(core, timeout=None):
    return control(core, "status", timeout=timeout)["status"]


def connect(receiver, sender, timeout):
    address = eventually(f"{sender.name} signed endpoint", lambda left: status(sender, left)["address"], timeout)
    control(receiver, "peer", address=address, timeout=timeout)


def opted_in(harness, core):
    initial = status(core)
    require(initial["state"] == "off" and initial["address"] is None, f"{core.name} started transport before opt-in")
    require(not core.db.with_suffix(".db.sync").exists(), f"{core.name} opened a sync directory before opt-in")
    requested = control(core, "opt_in")["status"]
    require(requested["restartRequired"] and requested["address"] is None, f"{core.name} did not defer sync startup")
    harness.restart(core)
    persisted = status(core)
    require(persisted["optedIn"] and persisted["state"] == "off" and persisted["address"] is None,
            f"{core.name} did not preserve inactive opt-in across restart")


def paired(a, b):
    offer = control(a, "pair_offer")["offer"]
    request = control(b, "pair_request", offer=offer, deviceName=b.name)["request"]
    challenge = control(a, "pair_challenge", request=request)["challenge"]
    result = control(b, "pair_answer", challenge=challenge)
    code = control(a, "pair_compare", answer=result["answer"])["code"]
    require(result["code"] == code, "the two local pairing comparison codes differed")
    approval = control(a, "pair_approve", code=code)["approval"]
    control(b, "pair_accept", approval=approval)


def active_user(core, timeout):
    return eventually(
        f"{core.name} enrolled app sign-in",
        lambda left: core.rpc("query", "users:me", timeout=left),
        timeout, retry=(H1["HarnessError"],),
    )


def user_is(core, user, person, timeout):
    ident = active_user(core, timeout)
    require(ident["_id"] == user and status(core)["personId"] == person,
            f"{core.name} activated a different app user or signed person")


def assert_isolation(a, b):
    require(a.port != b.port and a.db != b.db and a._key != b._key,
            "cores did not have separate app databases, keys and ports")
    paths = [a.db, b.db, *(core.db.with_suffix(".db.sync") / "sync.db" for core in (a, b))]
    require(all(path.is_file() for path in paths), "one or more profile databases are missing")
    for path in paths:
        with path.open("rb") as source:
            header = source.read(16)
        require(len(header) == 16 and header != b"SQLite format 3\x00", f"{path.name} has no encrypted header")
    require(status(a)["address"]["id"] != status(b)["address"]["id"], "cores shared a signed endpoint identity")


def provision(harness, *, before_create=None):
    a = harness.a
    owner = a.sign_in()
    workspace = a.rpc("mutation", "workspaces:create", {"name": "Acceptance workspace"})
    project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Sync release checks"})
    if before_create:
        before_create(a, owner, workspace, project)
    opted_in(harness, a)
    source = control(a, "create", workspaceId=workspace, deviceName=a.name)
    eventually("source sync endpoint", lambda left: status(a, left)["address"], harness.timeout)
    return owner, workspace, project, source["status"]["personId"], source["recoveryWords"]


def attach_pair(harness, a, b, owner, person):
    opted_in(harness, b)
    paired(a, b)
    connect(a, b, harness.timeout)
    connect(b, a, harness.timeout)
    user_is(b, owner, person, harness.timeout)
    assert_isolation(a, b)


def attach_invite(harness, a, b):
    opted_in(harness, b)
    invitation = control(a, "invite")["invitation"]
    request = control(b, "accept", invitation=invitation, personName="Invited member", deviceName=b.name)["request"]
    welcome = control(a, "accept", request=request)["welcome"]
    require(control(a, "accept", request=request)["welcome"] == welcome,
            "an identical admission retry returned a different welcome")
    control(b, "accept", welcome=welcome)
    connect(a, b, harness.timeout)
    connect(b, a, harness.timeout)
    user = active_user(b, harness.timeout)
    assert_isolation(a, b)
    return user


def provision_seam(harness):
    a, b = harness.a, harness.b
    a.sign_in()
    workspace = a.rpc("mutation", "workspaces:create", {"name": "Acceptance workspace"})
    project = a.rpc("mutation", "projects:create", {"workspaceId": workspace, "name": "Signed project"})

    def fixture(core, action, **args):
        return harness.transport.request(core, action, timeout=harness.timeout, **args)

    invitation = fixture(a, "invite", workspace=workspace)
    request = fixture(b, "join", invite=invitation)
    welcome = fixture(a, "enroll", workspace=workspace, project=project, join=request)
    fixture(b, "install", invite=invitation, join=request, enrollment=welcome)
    harness.heal()
    harness.flush()
    harness.wait_for_quiescence()
    return workspace, project


def blob_restart(run):
    transfer = HOST.get("attachment_crosses_after_restart")
    if transfer is None:
        raise Blocked("H2 hosted attachment fixture has not landed")
    with run.seam() as harness:
        workspace, project = provision_seam(harness)
        with redirect_stdout(StringIO()):
            transfer(harness, harness.transport, workspace, project, harness.timeout)
    return "receiver resumed the verified blob after restart and read matching full and range bytes"


def issue(core, project, title):
    return core.rpc("mutation", "issues:create", {
        "projectId": project, "title": title, "status": "todo", "priority": 2,
    })["id"]


def issue_row(core, issue_id, timeout=None):
    result = core.rpc("query", "issues:get", {"issueId": issue_id}, timeout=timeout)
    return result["issue"] if result else None


def wait_issue(core, issue_id, title, timeout):
    def read(left):
        row = issue_row(core, issue_id, left)
        return row if row and row["title"] == title else None

    return eventually(f"{core.name} issue {title!r}", read, timeout)


def api_barrier(harness, project, label, *, compare_heads=True):
    """Cross causal markers, then wait for the signed heads and local work if observable."""
    a, b = harness.a, harness.b
    for core in (a, b):
        active_user(core, harness.timeout)
    for source, target in ((a, b), (b, a)):
        title = f"{label} barrier {source.name}"
        marker = issue(source, project, title)
        wait_issue(target, marker, title, harness.timeout)
    for core in (a, b):
        eventually(f"{core.name} completed sync round",
                   lambda left: status(core, left)["state"] == "up_to_date", harness.timeout)

    if compare_heads and harness.profile_state:
        def settled(left):
            states = [harness.profile_state.sample(core, left) for core in (a, b)]
            return states if caught_up(states) else None

        return eventually("identical signed heads, sealed outboxes and local quiescence", settled, harness.timeout)
    return None


class Run:
    def __init__(self, name, args):
        self.name = name
        self.args = args
        self.root = Path(tempfile.mkdtemp(prefix=f"{name}-", dir=args.scratch))
        self.checks = []
        self.authority_refusals = []

    def authority_refused(self, operation, error):
        if (error.get("code") != "unavailable"
                or error.get("message") != "The shared workspace authority is unavailable"):
            return False
        self.authority_refusals.append(operation)
        return True

    @contextmanager
    def scratch(self):
        original = tempfile.tempdir
        tempfile.tempdir = str(self.root)
        try:
            yield
        finally:
            tempfile.tempdir = original

    @contextmanager
    def native(self, *, rollout=True, trace_path=False, force_relay=False, prepare=None):
        name = "opted-in-core" if rollout else "rollout-off-core"
        if force_relay:
            name += "-forced-relay"
        launcher = self.root / name
        trace = "error,krnl_api::sync_control=debug"
        if trace_path:
            trace += ",krnl_sync::net::framing=debug"
        launcher.write_text(
            f'#!/bin/sh\nRUST_LOG={trace} KRNL_SYNC_ROLLOUT={int(rollout)} KRNL_SYNC_RELAY_ONLY={int(force_relay)} '
            f'exec {shlex.quote(str(self.args.core))} "$@"\n',
            encoding="utf-8",
        )
        launcher.chmod(0o700)
        roots = {}

        def flags(core):
            if core.name not in roots:
                if prepare:
                    prepare(core)
                roots[core.name] = secrets.token_hex(32)
            return "--sync-loopback", "--device-root-hex", roots[core.name]

        harness = LIFECYCLE["Harness"](launcher, timeout=self.args.timeout, keep=True, launch_args=flags)
        harness.profile_state = ProfileState(self.args.profile_probe, roots) if self.args.profile_probe else None
        with harness:
            yield harness

    @contextmanager
    def seam(self, *, integrations=False):
        if not self.args.seam_core:
            raise Blocked("H2 test-identities seam requires --seam-core")
        launcher = self.root / "h4-seam-core"
        launcher.write_text(
            '#!/bin/sh\nRUST_LOG=error,krnl_api::sync_control=debug,krnl_sync::net::framing=debug '
            f'exec {shlex.quote(str(self.args.seam_core))} "$@"\n', encoding="utf-8",
        )
        launcher.chmod(0o700)
        transport = HOST["Loopback"]()
        launch_args = (lambda _: ("--h4-memory-github",)) if integrations else None
        with H1["Harness"](launcher, timeout=self.args.timeout, keep=True,
                           transport=transport, sync_profile=True, launch_args=launch_args) as harness:
            harness.profile_state = ProfileState(self.args.profile_probe, {}) if self.args.profile_probe else None
            yield harness

    def record(self, name, state, detail=None, *, mode="production controls", source=None, owner=None):
        result = {"check": name, "status": state, "mode": mode}
        if detail:
            detail = " ".join(detail.splitlines())
            result["detail"] = detail
        if source:
            result["source"] = source
        if owner:
            result["owner"] = owner
        result["logs"] = [str(path) for path in sorted(self.root.glob("krnl-sync-harness-*/*/serve-*.stderr.log"))]
        self.checks.append(result)
        if source and state == "fail" and self.args.findings:
            with self.args.findings.open("a", encoding="utf-8") as output:
                build = getattr(self.args, "build_head", None)
                prefix = f"{build[:8]} | " if build else ""
                assigned = f" | owner {owner}" if owner else ""
                output.write(f"{prefix}{self.name}/{name} | {detail}{assigned} | suspect {source} "
                             f"| logs {', '.join(result['logs'])}\n")

    def check(self, name, operation, *, mode="production controls", source=None, owner=None):
        first = len(self.authority_refusals)
        result, detail = "pass", None
        try:
            detail = operation()
        except Blocked as error:
            result, detail = "blocked", str(error)
        except Exception as error:
            result, detail = "fail", self.describe(error)
            data = getattr(error, "data", {})
            if isinstance(data, dict):
                self.authority_refused(name, data)
        refused = list(dict.fromkeys(self.authority_refusals[first:]))
        if refused:
            operations = ", ".join(refused)
            note = f"Known m-h2c fault. Forwarded authority refused {operations} with unavailable while expected online."
            detail = f"{note} {detail}" if detail else note
            if result == "pass":
                result = "fail"
            source = "krnl-sync/src/net/framing.rs"
        self.record(name, result, detail, mode=mode, source=source, owner=owner)

    @staticmethod
    def describe(error):
        sites = traceback.extract_tb(error.__traceback__)[-3:]
        location = " <- ".join(f"{Path(site.filename).name}:{site.lineno}" for site in reversed(sites))
        if isinstance(error, (Failure, TimeoutError, RuntimeError)) or type(error).__name__ == "HarnessError":
            return f"{error} ({location})"
        return f"{type(error).__name__} at {location}"
