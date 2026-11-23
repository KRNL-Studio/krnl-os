#!/usr/bin/env python3
"""Prove an upgrade with each historical production core and new private profiles."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))

from g5 import joined
from upgrade_matrix_core import (
    ApiError, Core, Failure, Probe, Profile, canonical, compare_sql, discard_profile, export_evidence, file_digest,
    require, running, save, storage_delta, stop_requested,
)
from upgrade_matrix_fixture import Fixture, export_value, file_read
from upgrade_matrix_enrollment import enrollment_delta, interrupted_enrollment, queued_run_after_enrollment, shared_writes
from upgrade_matrix_projection import DEVICE_READS, DEVICE_TABLES, pair_projection, portable_export

HEADS = ("7ec79d52", "9fe1220f", "56ac42f9", "28809af0", "f33254b1", "e024da7b", "e02c62f8")

def artifact(path, expected=None):
    binary = path.resolve(strict=True)
    require(binary.is_file() and os.access(binary, os.X_OK), f"{binary} is not executable")
    head = (binary.parent / "head.txt").read_text().strip()
    sha = (binary.parent / "sha256.txt").read_text().strip()
    require(len(head) == 40 and all(c in "0123456789abcdef" for c in head), "invalid full source commit")
    if expected:
        require(head.startswith(expected), f"{binary.name} is recorded at a different source commit")
    require(file_digest(binary) == sha, f"binary digest disagreed with the pinned manifest at {binary.parent}")
    return binary, {"head": head, "sha256": sha}


def check_health(core, recorded):
    commit = core.health.get("commit")
    if commit:
        require(commit == recorded["head"], "production health reported a different source commit")


def count(snapshot):
    return sum(len(table["records"]) for table in snapshot.values())

def app_count(snapshot):
    return sum(len(table["records"]) for table in snapshot.values()
               if {"id", "doc", "created"}.issubset(table["columns"]))


def differences(before, after):
    changes = {}
    for section in ("rows", "attachments", "files", "direct"):
        for name, value in before[section].items():
            observed = after[section].get(name)
            if name not in after[section] or value != observed:
                entry = {"missing": name not in after[section]}
                if isinstance(value, list) and isinstance(observed, list):
                    expected = Counter(map(canonical, value))
                    actual = Counter(map(canonical, observed))
                    entry.update(before=len(value), after=len(observed),
                                 removed=sum((expected - actual).values()), added=sum((actual - expected).values()))
                changes[f"{section}/{name}"] = entry
    return changes


def added_member_status(before, after):
    label = "members and agents"
    old, new = (snap["direct"].get(label) for snap in (before, after))
    if not isinstance(old, list) or not isinstance(new, list) or len(old) != len(new):
        return False
    old_rows = {row["member"]["_id"]: row for row in old}
    new_rows = {row["member"]["_id"]: row for row in new}
    if set(old_rows) != set(new_rows):
        return False
    return all(row == {key: value for key, value in new_rows[id_].items()
                       if key != "status" or "status" in row}
               for id_, row in old_rows.items())


def wait(label, seconds, operation):
    deadline = time.monotonic() + seconds
    while True:
        try:
            result = operation()
        except ApiError as error:
            if not any(code in str(error) for code in ("429", "503", "not_found", "sync_profile_unavailable")):
                raise
            result = None
        if result:
            return result
        if time.monotonic() >= deadline:
            raise Failure(f"{label} did not complete within {seconds:g}s")
        time.sleep(0.3)


class WalProgress:
    """Count complete WAL commit frames without viewing encrypted page bodies."""
    def __init__(self, profile):
        self.path = profile.db.with_suffix(".db-wal")
        self.salt = None
        self.offset = 32
        self.commits = 0

    def count(self):
        try:
            stream = self.path.open("rb")
        except FileNotFoundError:
            return 0
        with stream:
            header = stream.read(32)
            if len(header) != 32 or header[:4] not in (b"\x37\x7f\x06\x82", b"\x37\x7f\x06\x83"):
                return 0
            size = int.from_bytes(header[8:12], "big")
            if size < 512 or size > 65536:
                return 0
            stride = size + 24
            available = os.fstat(stream.fileno()).st_size
            salt = header[16:24]
            if salt != self.salt or available < self.offset:
                self.salt, self.offset, self.commits = salt, 32, 0
            while self.offset + stride <= available:
                stream.seek(self.offset)
                entry = stream.read(24)
                if len(entry) != 24 or entry[8:16] != salt:
                    break
                if int.from_bytes(entry[4:8], "big"):
                    self.commits += 1
                self.offset += stride
            return self.commits


class Case:
    def __init__(self, args, rev, candidate, production, run_dir):
        self.args, self.rev, self.candidate = args, rev, candidate
        self.root = run_dir / rev
        self.root.mkdir(mode=0o700)
        self.logs = args.out / rev
        self.logs.mkdir(mode=0o700)
        self.probe = Probe(args.probe, args.timeout)
        self.fixture = Fixture(f"Upgrade {rev}")
        self.result = {"starting_build": rev, "candidate": production, "checks": {}, "interruptions": []}

    def record(self, check, status, **detail):
        self.result["checks"][check] = {"status": status, **detail}
        save(self.logs / "result.json", self.result)

    def finding(self, check, detail):
        with self.args.findings.open("a") as log:
            log.write(f"{self.rev} -> {self.result['candidate']['head'][:8]} | {check} | {detail} | {self.logs}\n")
            log.flush()
            os.fsync(log.fileno())

    def snapshot(self, core, label, before=None):
        self.probe.quiet(core.profile)
        value = self.fixture.snapshot(core, before)
        save(self.root / f"{label}.json", export_evidence(value))
        return value

    def ordinary(self, old, provenance):
        self.result["old"] = provenance
        original = Profile(self.root / "historical")
        self.original = original
        with running(old, original, self.logs / "old.stderr.log", self.args.timeout) as core:
            check_health(core, provenance)
            self.fixture.seed(core)
            self.before = self.snapshot(core, "before")
        self.probe.check(original)
        self.original_rows = self.probe.snapshot(original)
        self.original_ledger = self.probe.migrations(original)
        save(self.root / "before-row-digests.json", self.original_rows)
        self.result["rows_before"] = count(self.original_rows)
        self.result["application_rows_before"] = app_count(self.original_rows)
        self.result["export_rows_before"] = sum(map(len, self.before["rows"].values()))
        self.result["coverage"] = self.fixture.coverage
        self.record("historical fixture", "fail" if any(
            item["status"] == "failed" for item in self.fixture.coverage.values()) else "pass",
            workspace_export=self.before["export_available"], successful_direct_reads=len(self.before["direct"]),
            read_errors=self.before["read_errors"])
        # This is the exact database file opened by the old core. Branches for restart,
        # interrupted upgrade, and downgrade are made only while their cores are stopped.
        self.pristine = original.clone(self.root / "pristine")
        with running(self.candidate, original, self.logs / "candidate.stderr.log", self.args.timeout) as core:
            check_health(core, self.result["candidate"])
            startup = core.start_seconds
            self.after = self.snapshot(core, "after", self.before)
            screens = {}
            for name, (path, params) in self.fixture.reads.items():
                try:
                    core.rpc("query", path, **params)
                    screens[name] = {"status": "pass", "path": path}
                except ApiError as error:
                    screens[name] = {"status": "fail", "path": path, "detail": str(error)}
            self.result["screen_reads"] = screens
        self.probe.check(original)
        self.upgraded_rows = self.probe.snapshot(original)
        self.upgraded_ledger = self.probe.migrations(original)
        self.result["rows_after"] = count(self.upgraded_rows)
        self.result["application_rows_after"] = app_count(self.upgraded_rows)
        self.result["export_rows_after"] = sum(map(len, self.after["rows"].values()))
        save(self.root / "after-row-digests.json", self.upgraded_rows)
        self.result["new_migrations"] = migrations = [
            name for name in self.upgraded_ledger if name not in self.original_ledger]
        ledger_changes = [name for name, stamp in self.original_ledger.items() if self.upgraded_ledger.get(name) != stamp]
        self.api_diff = differences(self.before, self.after)
        self.raw_diff, justified = storage_delta(self.original_rows, self.upgraded_rows, migrations)
        if ("direct/members and agents" in self.api_diff and "members" not in self.raw_diff
                and "agentStatus" not in self.raw_diff and added_member_status(self.before, self.after)):
            self.api_diff.pop("direct/members and agents")
            justified["members:list read projection"] = "Candidate also exposes stored runner status. All original fields matched."
        if self.raw_diff or ledger_changes:
            self.finding("first-open SQL preservation", canonical({"tables": self.raw_diff, "ledger": ledger_changes}))
        if self.api_diff:
            self.finding("first-open API preservation", canonical(self.api_diff))
        self.record("upgrade", "fail" if self.raw_diff or self.api_diff or ledger_changes else "pass",
                    startup_seconds=round(startup, 4), api_differences=self.api_diff,
                    sql_differences=self.raw_diff, justified_differences=justified,
                    original_migration_records_changed=ledger_changes)
        self.record("screen reads", "fail" if any(row["status"] == "fail" for row in screens.values()) else "pass",
                    passed=sum(row["status"] == "pass" for row in screens.values()), total=len(screens))

    def repeated(self):
        with running(self.candidate, self.original, self.logs / "second-start.stderr.log", self.args.timeout) as core:
            again = self.snapshot(core, "second-start", self.after)
        changed = differences(self.after, again)
        sql = compare_sql(self.upgraded_rows, self.probe.snapshot(self.original))
        ledger = self.probe.migrations(self.original)
        require(not changed and not sql and ledger == self.upgraded_ledger,
                f"second start changed rows or migration records {canonical({'api': changed, 'sql': sql})}")
        self.record("second start", "pass")

    def downgrade(self, old):
        clone = self.original.clone(self.root / "downgrade")
        before = clone.bytes()
        refusal = None
        with_alive = False
        core = Core(old, clone, self.logs / "downgrade.stderr.log", self.args.timeout)
        try:
            core.start()
            with_alive = True
        except Failure as error:
            refusal = str(error)
        finally:
            core.stop()
        unchanged = clone.bytes() == before and not compare_sql(self.upgraded_rows, self.probe.snapshot(clone))
        if not unchanged:
            self.finding("downgrade modified the database", f"old build listened={with_alive}")
        self.record("old core refusal", "pass" if refusal and "newer KRNL OS" in refusal and unchanged else "fail",
                    listened=with_alive, message=refusal, unchanged=unchanged)

    def crash_case(self, label, *, delay=None, after_commits=None, pause_between_commits=False):
        copy = self.pristine.clone(self.root / label)
        core = Core(self.candidate, copy, self.logs / f"{label}.stderr.log", self.args.timeout)
        should_kill = False
        try:
            core.launch()
            if delay is not None:
                should_kill = not core.announced(delay / 1000)
            else:
                wal = WalProgress(copy)
                deadline = time.monotonic() + min(15, self.args.timeout)
                paused = False
                while time.monotonic() < deadline:
                    if core.announced(0):
                        break
                    committed = wal.count()
                    if committed >= after_commits:
                        should_kill = True
                        break
                    if pause_between_commits and committed >= after_commits - 1:
                        if paused:
                            core.process.send_signal(signal.SIGCONT)
                            time.sleep(0.00005)
                        core.process.send_signal(signal.SIGSTOP)
                        paused = True
                    time.sleep(0.00015)
                if paused and not should_kill:
                    core.process.send_signal(signal.SIGCONT)
            stopped = core.stop(kill=should_kill)
        finally:
            core.stop(kill=True)
        record = {"attempt": label, "delay_ms": delay, "target_wal_commits": after_commits,
                  "paused_between_commits": pause_between_commits,
                  "killed": should_kill and stopped == -signal.SIGKILL}
        if not record["killed"]:
            return {**record, "status": "missed startup window"}
        partial = self.probe.migrations(copy)
        record["durable_new_migrations"] = [name for name in partial if name not in self.original_ledger]
        require(all(partial.get(name) == stamp for name, stamp in self.original_ledger.items()),
                f"{label} lost the original migration ledger")
        with running(self.candidate, copy, self.logs / f"{label}-resume.stderr.log", self.args.timeout) as recovered:
            after = self.snapshot(recovered, f"{label}-after", self.after)
        self.probe.check(copy)
        complete = self.probe.migrations(copy)
        state = self.probe.snapshot(copy)
        sql, _ = storage_delta(self.upgraded_rows, state, self.result["new_migrations"], independent_boot=True)
        api = differences(self.after, after)
        preserved = not sql and not api and set(complete) == set(self.upgraded_ledger) and all(
            complete.get(key) == stamp for key, stamp in self.original_ledger.items())
        if not preserved:
            self.finding(label + " interrupted recovery", canonical({"sql": sql, "api": api}))
        return {**record, "status": "pass" if preserved else "fail", "sql_differences": sql, "api_differences": api}

    def interrupts(self):
        def attempt(label, **params):
            try:
                result = self.crash_case(label, **params)
            except (Failure, OSError, ValueError) as error:
                self.finding(label, str(error))
                result = {"attempt": label, "status": "fail", "error": str(error)}
            self.result["interruptions"].append(result)
            save(self.logs / "result.json", self.result)

        for delay in self.args.delay_ms:
            attempt(f"kill-at-{delay}ms", delay=delay)
        new_migrations = self.result["new_migrations"]
        for round_ in range(10):
            for ordinal in range(1, len(new_migrations) + 1):
                if any(len(item.get("durable_new_migrations", [])) == ordinal
                       for item in self.result["interruptions"]):
                    continue
                # A fast migration can complete the next WAL transaction before the
                # signal lands. Try the adjacent trigger after the ordinary retries.
                trigger = ordinal - 1 if ordinal > 1 and round_ >= 4 and round_ % 2 == 0 else ordinal
                attempt(f"kill-after-commit-{ordinal}-{round_ + 1}", after_commits=trigger,
                        pause_between_commits=round_ >= 2)
        passes = sum(item["status"] == "pass" for item in self.result["interruptions"])
        failed = sum(item["status"] == "fail" for item in self.result["interruptions"])
        observed = {}
        for item in self.result["interruptions"]:
            if item["status"] != "pass":
                continue
            names = set(item["durable_new_migrations"])
            observed.setdefault(len(names), names)
            require(observed[len(names)] == names, "same migration position committed a different set of names")
        actual_steps = {}
        for ordinal in range(1, len(new_migrations) + 1):
            if ordinal in observed and ordinal - 1 in observed:
                delta = observed[ordinal] - observed[ordinal - 1]
                require(len(delta) == 1, "interrupted ledgers do not form nested committed prefixes")
                actual_steps[ordinal] = next(iter(delta))
        missing = sorted(set(range(len(new_migrations) + 1)) - observed.keys())
        self.record("interrupted upgrades", "fail" if failed or not passes else "partial" if missing else "pass",
                    passed=passes, failed=failed, named_migrations=len(new_migrations),
                    missing_commit_boundaries=missing, observed_commit_counts=sorted(observed),
                    witnessed_migration_commits=actual_steps)

    def writes(self):
        clone = self.original.clone(self.root / "candidate-writes")
        with running(self.candidate, clone, self.logs / "writes.stderr.log", self.args.timeout) as core:
            new = Fixture(f"Post-upgrade writes {self.rev}")
            new.seed(core)
            after = new.snapshot(core)
        fails = [name for name, item in new.coverage.items() if item["status"] == "failed"]
        self.record("post-upgrade writes", "fail" if fails else "pass",
                    writes=new.coverage, successful_reads=len(after["direct"]))

    def sync(self, profile=None, fixture=None, before=None, *, prefix=""):
        timeout = self.args.sync_timeout
        profile, fixture, before = profile or self.original, fixture or self.fixture, before or self.before
        ws = fixture.ids["workspace"]
        replica = Profile(self.root / f"{prefix}paired")
        with running(self.candidate, profile, self.logs / f"{prefix}sync-source.stderr.log", self.args.timeout,
                     sync=True) as a, running(self.candidate, replica, self.logs / f"{prefix}sync-peer.stderr.log",
                                               self.args.timeout, sync=True) as b:
            for core in (a, b):
                core.control("opt_in")
                core.stop()
                core.start()
            self.probe.quiet(profile)
            original_data = self.enrollment_rows(profile)
            original_user = a.rpc("query", "users:me")["_id"]
            a.control("create", workspaceId=ws, deviceName="Upgraded")
            changed, added_grants = enrollment_delta(original_data, self.enrollment_rows(profile), captured=True)
            require(a.rpc("query", "users:me")["_id"] == original_user, "enrollment replaced the source user")
            if changed:
                self.finding("source enrollment modified existing app data", canonical(changed))
            self.record(f"{prefix}source enrollment preservation", "fail" if changed else "pass",
                        changes=changed, signed_projection_grants_added=added_grants)
            wait("upgraded source's signed endpoint", timeout, lambda: a.status()["address"])
            joined(a, b, "pair")
            wait("paired endpoint", timeout, lambda: b.status()["address"])
            for receiver, sender in ((a, b), (b, a)):
                receiver.control("peer", address=sender.status()["address"])
            deadline = time.monotonic() + timeout
            direct = {k: v for k, v in fixture.reads.items() if k in before["direct"] and k not in DEVICE_READS}
            latest = {}
            latest_raw = {}
            pending = set(direct)
            next_poll = 0.0

            def observe():
                nonlocal next_poll
                now = time.monotonic()
                if now < next_poll:
                    return None
                next_poll = now + 0.9
                if b.status().get("personId") != a.status().get("personId"):
                    return None
                selected = [(name, spec) for name, spec in direct.items() if name in pending]
                for offset in range(0, len(selected), 16):
                    page = selected[offset:offset + 16]
                    replies = b.batch([{"kind": "query", "path": path, "args": params} for _, (path, params) in page])
                    for (name, (path, _)), reply in zip(page, replies):
                        try:
                            raw = export_value(b.answer(path, reply))
                        except ApiError as error:
                            if any(code in str(error) for code in ("not_found", "unavailable")):
                                continue
                            raise
                        latest_raw[name] = raw
                        normalized = pair_projection(path, raw)
                        latest[name] = normalized
                        if normalized == pair_projection(path, before["direct"][name]):
                            pending.discard(name)
                return latest if not pending else None

            try:
                peer_direct = wait("historical application reads on the paired device", timeout, observe)
            except Failure:
                if not latest.get("issue detail"):
                    raise
                peer_direct = latest
            tables = portable_export(before["rows"])
            snapshot_input = {**before, "direct": {}}
            expected_export = {**snapshot_input, "rows": tables, "attachments": {}, "files": {}}
            peer = fixture.snapshot(b, snapshot_input)
            while True:
                projected = {**peer, "rows": portable_export(peer["rows"])}
                differences_ = differences(expected_export, projected)
                if not differences_ or time.monotonic() >= deadline:
                    break
                retry = {key: rows for key, rows in before["rows"].items() if f"rows/{key}" in differences_}
                if not retry:
                    break
                time.sleep(0.7)
                refreshed = fixture.snapshot(b, {**snapshot_input, "rows": retry})
                peer["rows"].update(refreshed["rows"])
                peer["attachments"].update(refreshed["attachments"])
                peer["files"].update(refreshed["files"])
            raw_export = differences({**snapshot_input, "attachments": {}, "files": {}}, peer)
            for name in before["direct"].keys() & DEVICE_READS.keys():
                path, params = fixture.reads[name]
                try:
                    latest_raw[name] = export_value(b.rpc("query", path, **params))
                except ApiError as error:
                    peer["read_errors"][name] = {"detail": str(error), "missing": error.missing}
            peer["direct"] = latest_raw
            save(self.root / f"{prefix}paired-export.json", export_evidence(peer))
            raw_direct = differences({**snapshot_input, "rows": {}, "attachments": {}, "files": {},
                                      "direct": before["direct"]}, peer)
            direct_differences = sorted(
                name for name, (path, _) in direct.items()
                if name not in peer_direct or peer_direct[name] != pair_projection(path, before["direct"][name])
            )
            files = {file_id: {"bytes": item["bytes"], "sha256": item["sha256"]}
                     for file_id, item in fixture.files.items()}

            def files_ready():
                checked = {key: file_read(b, key) for key in files}
                return checked if checked == files else None

            file_error = None
            if files:
                try:
                    wait("paired download of the historical attachment bytes", timeout, files_ready)
                except Failure as error:
                    file_error = str(error)
                    self.finding("sync attachment delivery", f"{file_error} | owner m-h2")
            states = {core.side: core.status()["state"] for core in (a, b)}
            if differences_ or direct_differences:
                self.finding("paired projection", canonical({"rows": differences_, "reads": direct_differences}))
            check = "sync supported subset" if prefix else "sync"
            self.record(check, "fail" if differences_ or direct_differences or file_error else "pass",
                        pinned_shared_tables=sorted(tables), direct_reads=sorted(peer_direct),
                        differences=differences_, differing_reads=direct_differences, file_error=file_error,
                        raw_export_differences=raw_export, device_tables=DEVICE_TABLES, device_reads=DEVICE_READS,
                        raw_direct_differences=raw_direct, file_checksums=len(files) if file_error is None else 0,
                        caught_up=states)
            if self.rev == "fresh" and not prefix:
                self.check("pre-enrollment run executes once", lambda: queued_run_after_enrollment(a, b, fixture))
            if not prefix:
                for writer, reader, direction in ((a, b, "source"), (b, a, "replica")):
                    self.check(f"{direction} writes reach the other device", lambda: {
                        "categories": shared_writes(writer, reader, ws, fixture.ids["project"], direction, timeout, wait),
                    })

    def check(self, name, operation):
        try:
            self.record(name, "pass", **operation())
        except (Failure, OSError, ValueError, KeyError, IndexError, StopIteration) as error:
            self.finding(name, str(error))
            self.record(name, "fail", error=str(error))

    def enrollment_rows(self, profile):
        app_auxiliary = {"fileChunks", "fileUploads", "fileUploadChunks", "fileUploadNonces", "docRevisionFiles",
                         "databaseFormPublications", "productCredentials"}
        return {name: table for name, table in self.probe.snapshot(profile).items()
                if name != "deviceSignIns" and (
                    {"id", "created", "doc"}.issubset(table["columns"]) or name in app_auxiliary)}

    def enrollment_interruptions(self):
        delays = (0, 5, 15, 40, 90, 120, 150, 200, 350, 700)
        trials = [interrupted_enrollment(self, delay) for delay in delays]
        failures = [trial for trial in trials if trial["status"] != "pass"]
        if failures:
            self.finding("interrupted source enrollment", canonical(failures))
        phases = {tuple(trial["at_kill"].values()) for trial in trials}
        self.record("interrupted source enrollment", "fail" if failures else "pass",
                    passed=len(trials) - len(failures), observed_phases=len(phases), trials=trials)

    def reduced_sync(self, old):
        fixture = Fixture(f"Supported sync subset {self.rev}")
        origin = Profile(self.root / "subset-historical")
        with running(old, origin, self.logs / "subset-old.stderr.log", self.args.timeout) as core:
            fixture.seed(core, reduced=True)
            self.probe.quiet(origin)
            before = fixture.snapshot(core)
        save(self.root / "subset-before.json", export_evidence(before))
        self.sync(origin, fixture, before, prefix="subset-")

    def run(self, old, provenance):
        self.ordinary(old, provenance)
        actions = [("second start", self.repeated)]
        if self.rev != "fresh":
            actions.extend((("old core refusal", lambda: self.downgrade(old)), ("interrupted upgrades", self.interrupts)))
        else:
            actions.append(("interrupted source enrollment", self.enrollment_interruptions))
        actions.extend((("post-upgrade writes", self.writes), ("sync", self.sync)))
        for check, action in actions:
            try:
                action()
            except (Failure, OSError, ValueError, KeyError, IndexError, StopIteration) as error:
                self.finding(check, str(error))
                self.record(check, "fail", error=str(error))
                if check == "sync" and "sync create: HTTP 409" in str(error):
                    try:
                        self.reduced_sync(old)
                    except (Failure, OSError, ValueError, KeyError, IndexError, StopIteration) as subset:
                        self.record("sync supported subset", "fail", error=str(subset))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--old-bins", required=True, type=Path, help="one pinned artifact directory per starting hash")
    parser.add_argument("--candidate", required=True, type=Path, help="candidate production krnl-serve")
    parser.add_argument("--candidate-head", help="expected candidate commit prefix")
    parser.add_argument("--probe", required=True, type=Path, help="upgrade-probe linked to the bundled SQLCipher")
    parser.add_argument("--scratch", required=True, type=Path, help="parent for new private profiles and exports")
    parser.add_argument("--out", required=True, type=Path, help="new evidence directory")
    parser.add_argument("--findings", required=True, type=Path)
    parser.add_argument("--case", action="append", choices=(*HEADS, "fresh"))
    parser.add_argument("--timeout", type=float, default=60)
    parser.add_argument("--sync-timeout", type=float, default=90)
    parser.add_argument("--delay-ms", type=int, action="append", default=None)
    args = parser.parse_args()
    args.delay_ms = args.delay_ms or [0, 5, 15, 30, 60, 100]
    if any(delay < 0 or delay > 5000 for delay in args.delay_ms):
        parser.error("--delay-ms must be between 0 and 5000")
    if not all(0 < value < float("inf") for value in (args.timeout, args.sync_timeout)):
        parser.error("timeouts must be finite and positive")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, stop_requested)
    args.probe = args.probe.resolve(strict=True)
    args.scratch = args.scratch.resolve()
    args.out = args.out.resolve()
    args.scratch.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True)
    run_dir = Path(tempfile.mkdtemp(prefix="upgrade-matrix-", dir=args.scratch))
    candidate, provenance = artifact(args.candidate, args.candidate_head)
    evidence = {"candidate": provenance, "scratch": str(run_dir), "cases": []}
    for rev in args.case or HEADS:
        case = Case(args, rev, candidate, provenance, run_dir)
        try:
            binary, old = (candidate, provenance) if rev == "fresh" else artifact(args.old_bins / rev / "krnl-serve", rev)
            case.run(binary, old)
        except (Failure, OSError, ValueError, KeyError, IndexError, StopIteration) as error:
            case.finding("case", str(error))
            case.record("execution", "fail", error=str(error))
        checks = Counter(item["status"] for item in case.result["checks"].values())
        summary = case.result
        summary["status"] = "fail" if checks["fail"] else "partial" if checks["partial"] else "pass"
        evidence["cases"].append(summary)
        save(case.logs / "result.json", summary)
        save(args.out / "matrix.json", evidence)
        print(f"{rev} {summary['status'].upper()} rows {summary.get('rows_before', '?')} -> "
              f"{summary.get('rows_after', '?')}  {dict(checks)}", flush=True)
        summary["profile_bytes_discarded"] = sum(
            discard_profile(path) for path in sorted(case.root.iterdir()) if path.is_dir()
        )
        save(case.logs / "result.json", summary)
        save(args.out / "matrix.json", evidence)
    return int(any(item["status"] != "pass" for item in evidence["cases"]))


if __name__ == "__main__":
    sys.exit(main())
