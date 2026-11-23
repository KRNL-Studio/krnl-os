"""Isolated production cores and read-only SQLCipher snapshots for upgrade-matrix."""

from collections import Counter
from contextlib import contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import subprocess
import time
from urllib.parse import urlsplit


class Failure(RuntimeError):
    pass


class ApiError(Failure):
    def __init__(self, path, detail, *, missing=False):
        self.missing = missing
        super().__init__(f"{path}: {detail}")


def require(condition, detail):
    if not condition:
        raise Failure(detail)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(path):
    with path.open("rb") as file:
        sha = hashlib.sha256()
        for block in iter(lambda: file.read(1 << 20), b""):
            sha.update(block)
        return sha.hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def save(path, value):
    temp = path.with_suffix(path.suffix + ".part")
    with temp.open("w") as out:
        json.dump(value, out, sort_keys=True, indent=2)
        out.write("\n")
        out.flush()
        os.fsync(out.fileno())
    temp.replace(path)


def export_evidence(snapshot):
    def record(value):
        return {"rows": len(value), "sha256": digest(canonical(value).encode())}

    return {
        "sha256": digest(canonical(snapshot).encode()),
        "export_available": snapshot["export_available"],
        "rows": {name: record(value) for name, value in snapshot["rows"].items()},
        "attachments": {name: record(value) for name, value in snapshot["attachments"].items()},
        "direct": {name: digest(canonical(value).encode()) for name, value in snapshot["direct"].items()},
        "files": snapshot["files"],
        "read_errors": snapshot["read_errors"],
    }


def discard_profile(directory):
    """Remove only the known files of a stopped, generated profile."""
    require(directory.is_dir() and not directory.is_symlink(), f"unexpected profile path {directory}")
    sync = directory / "krnl.db.sync"
    require(not sync.is_symlink(), f"unexpected sync profile path {sync}")
    removed = 0
    for database in (directory / "krnl.db", sync / "sync.db"):
        for suffix in ("", "-wal", "-shm", ".krnl-lock"):
            path = database.with_name(database.name + suffix)
            require(not path.is_symlink(), f"unexpected profile file {path}")
            if path.is_file():
                removed += path.stat().st_size
                path.unlink()
    if sync.is_dir() and not any(sync.iterdir()):
        sync.rmdir()
    if not any(directory.iterdir()):
        directory.rmdir()
    return removed


def stop_requested(*_):
    raise KeyboardInterrupt


class Profile:
    def __init__(self, directory, key=None, device=None):
        self.directory = directory
        directory.mkdir(mode=0o700)
        self.db = directory / "krnl.db"
        self.key = key or secrets.token_hex(32)
        self.device = device or secrets.token_hex(32)

    def clone(self, directory):
        copy = Profile(directory, self.key, self.device)
        for source in self.data_files():
            shutil.copy2(source, directory / source.name)
        return copy

    def data_files(self):
        return [path for name in ("krnl.db", "krnl.db-wal")
                if (path := self.directory / name).is_file() and path.stat().st_size > 0]

    def bytes(self):
        return {path.name: file_digest(path) for path in self.data_files()}


class Core:
    def __init__(self, binary, profile, log, timeout, *, sync=False):
        self.binary, self.profile, self.log, self.timeout = binary, profile, log, timeout
        self.sync = sync
        self.token = secrets.token_urlsafe(32)
        self.name = profile.directory.name
        self.side = self.name
        self.process = None
        self.port = None

    def launch(self):
        flags = [str(self.binary), "--db", str(self.profile.db), "--port", "0", "--key-hex", self.profile.key,
                 "--device-root-hex", self.profile.device, "--sync-loopback", "--token", self.token,
                 "--name", "Upgrade fixture owner", "--email", "upgrade-owner@example.test"]
        settings = {"PATH": "/usr/bin:/bin", "TMPDIR": str(self.profile.directory),
                    "KRNL_SYNC_ROLLOUT": str(int(self.sync)), "RUST_LOG": "info"}
        self.started = time.monotonic()
        with self.log.open("ab") as stderr:
            self.process = subprocess.Popen(flags, cwd=self.profile.directory, env=settings,
                                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                            stderr=stderr, start_new_session=True)

    def announced(self, timeout):
        if not select.select([self.process.stdout], [], [], timeout)[0]:
            return False
        line = self.process.stdout.readline()
        if not line:
            require(self.process.poll() is not None or self.process.wait(timeout=3) is not None,
                    "core closed announcement before exiting")
            text = self.log.read_text(errors="replace")
            refusal = next((line.strip() for line in text.splitlines()[::-1] if "newer KRNL OS" in line), None)
            raise Failure(refusal or f"core exited {self.process.returncode} before listening. See {self.log.name}")
        url = urlsplit(json.loads(line)["url"])
        require(url.hostname == "127.0.0.1" and url.port and not url.username,
                "fixture core announced a non-loopback endpoint")
        self.port = url.port
        return True

    def start(self):
        self.launch()
        require(self.announced(self.timeout), f"core did not listen in {self.timeout:g}s")
        code, health = self.json("GET", "/api/health")
        require(code == 200 and health["ok"] and not health.get("people", False),
                "expected the healthy default-feature production core")
        self.health = health
        self.start_seconds = time.monotonic() - self.started

    def stop(self, *, kill=False):
        if self.process is None:
            return
        process, self.process = self.process, None
        try:
            if process.poll() is None:
                process.send_signal(signal.SIGKILL if kill else signal.SIGINT)
                try:
                    process.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        finally:
            process.stdout.close()
            self.port = None
        return process.returncode

    def request(self, method, path, body=None, *, headers=None):
        url = urlsplit(path)
        require(not url.netloc or (url.hostname == "127.0.0.1" and url.port == self.port),
                "fixture refused to call a URL outside its own core")
        path = url.path + (f"?{url.query}" if url.query else "")
        sent = {"Authorization": f"Bearer {self.token}", **(headers or {})}
        if isinstance(body, (dict, list)):
            body = canonical(body).encode()
            sent.setdefault("Content-Type", "application/json")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=self.timeout)
        try:
            conn.request(method, path, body, sent)
            with conn.getresponse() as reply:
                return reply.status, reply.read()
        finally:
            conn.close()

    def json(self, method, path, body=None, *, headers=None):
        status, raw = self.request(method, path, body, headers=headers)
        try:
            return status, json.loads(raw) if raw else None
        except (UnicodeError, ValueError):
            raise ApiError(urlsplit(path).path, f"HTTP {status} returned non-JSON", missing=status == 404) from None

    def batch(self, calls):
        status, body = self.json("POST", "/api/rpc", {"calls": calls})
        if status != 200:
            code = body.get("error", "") if isinstance(body, dict) else ""
            raise ApiError("/api/rpc", f"HTTP {status} {code}")
        require(len(body["results"]) == len(calls), "fixture RPC reply count changed")
        return body["results"]

    @staticmethod
    def answer(path, item):
        if item["status"] == "success":
            return item.get("value")
        message = item.get("errorMessage", "")
        code = item.get("errorData", {}).get("code", "error")
        missing = message.startswith("Could not find public function for ")
        raise ApiError(path, "function unavailable" if missing else f"{code} {message}".strip(), missing=missing)

    def rpc(self, kind, path, **args):
        item, = self.batch([{"kind": kind, "path": path, "args": args}])
        return self.answer(path, item)

    def control(self, action, **args):
        status, body = self.json("POST", "/api/sync", {"action": action, **args})
        if status != 200:
            raise ApiError(f"sync {action}", f"HTTP {status} {body.get('error', '')}")
        return body

    def status(self):
        return self.control("status")["status"]

    def agent(self, bearer, name, action, **args):
        status, body = self.json("POST", "/api/agent", {"agent": name, "action": action, "args": args},
                                 headers={"Authorization": f"Bearer {bearer}"})
        if status != 200:
            code = body.get("error", {}).get("code") if isinstance(body, dict) else None
            raise ApiError(action, f"HTTP {status} {code}", missing=status == 404)
        return body["result"]


@contextmanager
def running(binary, profile, log, timeout, *, sync=False):
    core = Core(binary, profile, log, timeout, sync=sync)
    try:
        core.start()
        yield core
    finally:
        core.stop()


class Probe:
    def __init__(self, binary, timeout):
        self.binary, self.timeout = binary, timeout

    def run(self, profile, *args):
        child = subprocess.run([str(self.binary), str(profile.db), *args], input=profile.key,
                               text=True, capture_output=True, timeout=self.timeout)
        require(child.returncode == 0, child.stderr.strip() or "read-only fixture probe failed")
        return child.stdout.splitlines()

    def migrations(self, profile):
        if not profile.db.is_file() or not profile.db.stat().st_size:
            return {}
        tables = self.run(profile, "select name from sqlite_schema where name = 'migrations'")
        if not tables:
            return {}
        return {decode(name): stamp for _, name, stamp in
                (line.split("\t") for line in self.run(profile, "select name, at from migrations"))}

    def snapshot(self, profile):
        table, columns, result = None, [], {}
        for line in self.run(profile):
            kind, *values = line.split("\t")
            if kind == "T":
                table, = values
                result[table] = {"columns": [], "records": []}
            elif kind == "C":
                columns = result[table]["columns"] = values
            else:
                # A separate digest per cell permits comparing old columns after an ALTER TABLE.
                require(len(columns) == len(values), f"SQLite read width changed in {table}")
                record = [digest(value.encode()) for value in values]
                result[table]["records"].append(record)
                if table == "ops":
                    kind = decode(values[columns.index("tbl")]) + "/" + decode(values[columns.index("field")])
                    result[table].setdefault("classes", {}).setdefault(kind, []).append(record)
                if table == "databaseForms":
                    fields = dict(zip(columns, values))
                    doc = json.loads(decode(fields["doc"]))
                    token, sha = doc.pop("token", None), doc.pop("tokenHash", None)
                    target = result[table]
                    target.setdefault("retained", []).append(
                        [fields["id"], fields["created"], digest(canonical(doc).encode())])
                    if valid_credential(sha):
                        target.setdefault("publications", []).append([
                            fields["id"], fields["id"], text_cell(token) if valid_credential(token) else "5", text_cell(sha),
                        ])
                if table == "databaseFormPublications":
                    result[table].setdefault("publications", []).append(values)
        for table in result.values():
            table["records"].sort()
            for field in ("retained", "publications"):
                if field in table:
                    table[field] = sorted(digest(canonical(row).encode()) for row in table[field])
        return result

    def check(self, profile):
        require(self.run(profile, "pragma integrity_check") == ["R\t36f6b"], "SQLite integrity_check did not return ok")

    def quiet(self, profile):
        sql = """select count(*) from _scheduled_functions where
                  json_extract(doc, '$.state.kind') = 'inProgress' or
                  (json_extract(doc, '$.state.kind') = 'pending' and
                   json_extract(doc, '$.scheduledTime') <= (julianday('now') - 2440587.5) * 86400000.0)"""
        deadline = time.monotonic() + min(15, self.timeout)
        while True:
            row, = self.run(profile, sql)
            if decode(row.split("\t")[1]) == "0":
                return
            require(time.monotonic() < deadline, "fixture's due jobs did not settle")
            time.sleep(0.2)


def decode(value):
    return bytes.fromhex(value[1:]).decode()


def text_cell(value):
    return "3" + value.encode().hex()


def valid_credential(value):
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def compare_sql(before, after):
    changes = {}
    for name, old in before.items():
        if name in {"migrations"}:
            continue
        new = after.get(name)
        if new is None or any(key not in new["columns"] for key in old["columns"]):
            changes[name] = {"before": len(old["records"]), "after": len(new["records"]) if new else 0,
                             "schema_loss": True}
            continue
        indexes = [new["columns"].index(key) for key in old["columns"]]
        expected = Counter(map(tuple, old["records"]))
        actual = Counter(tuple(row[index] for index in indexes) for row in new["records"])
        if expected != actual:
            changes[name] = {"before": sum(expected.values()),
                             "after": sum(actual.values()), "missing": sum((expected - actual).values()),
                             "added": sum((actual - expected).values())}
    return changes


RELATION = "database_relations/002-local-edge-key"
FORM = "database_forms/003-local-publication"
DIGEST = "staleDigests/001-table"
SEALING = "whats_true/002-local-product-credentials"


def without_ops(snapshot, excluded):
    if "ops" not in snapshot:
        return
    ops = snapshot["ops"]
    snapshot["ops"] = {**ops, "records": [row for kind, rows in ops.get("classes", {}).items()
                                         if kind not in excluded for row in rows]}


def storage_delta(before, after, migrations, *, independent_boot=False):
    old, new = dict(before), dict(after)
    justified = {}
    skip_old, skip_new = set(), set()
    if RELATION in migrations and not independent_boot:
        edges = "databaseRelationEdges"
        if not compare_sql({edges: old[edges]} if edges in old else {}, new):
            kinds = {key for key in old["ops"].get("classes", {}) if key.startswith("10120/")}
            if kinds and not kinds.intersection(new["ops"].get("classes", {})):
                skip_old.update(kinds)
                justified[RELATION] = "Only derived edge operations were retired. The stored relation edges matched."
    if FORM in migrations and "databaseForms" in old and not independent_boot:
        forms = old["databaseForms"]
        upgraded = new["databaseForms"]
        dropped = set(forms["columns"]) - set(upgraded["columns"])
        published = new["databaseFormPublications"].get("publications", [])
        if (dropped == {"ix_tokenHash_v", "ix_tokenHash_t"}
                and forms.get("retained", []) == upgraded.get("retained", [])
                and forms.get("publications", []) == published):
            old.pop("databaseForms")
            skip_old.update({"10131/token", "10131/tokenHash"})
            justified[FORM] = "Form rows matched and publication credentials moved intact to local storage."
    if DIGEST in migrations and "staleDigests" in new and len(new["staleDigests"]["records"]) <= 1:
        new_schedule = new["staleDigests"]
        new_scope = {key for key in new["ops"].get("classes", {}) if key.startswith("10340/")}
        old_schedule = old.get("staleDigests")
        if not independent_boot and old_schedule is None:
            skip_new.update(new_scope)
            if new_scope:
                justified[DIGEST] = "Candidate initialized a digest schedule in the newly created table."
        elif (
            independent_boot
            and old_schedule
            and old_schedule["columns"] == new_schedule["columns"]
            and len(old_schedule["records"]) <= 1
        ):
            # An independent cold boot may run before today's scheduled hour. The
            # predecessor had no digest table, so either boot may hold its first row.
            old.pop("staleDigests")
            skip_old.update(key for key in old["ops"].get("classes", {}) if key.startswith("10340/"))
            skip_new.update(new_scope)
    if independent_boot and SEALING in migrations:
        table = "productSealingKey"
        if len(old[table]["records"]) == len(new[table]["records"]) == 1:
            old.pop(table)
    without_ops(old, skip_old)
    without_ops(new, skip_new)
    return compare_sql(old, new), justified
