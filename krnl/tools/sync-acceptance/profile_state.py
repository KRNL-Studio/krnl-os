"""Read fixture-only stream and outbox evidence without a product test route."""

import hashlib
import hmac
import subprocess

# krnl-identity/src/{crypto,device}.rs. Only fresh H1 fixture roots reach this helper.
SYNC_KEY_LABEL = b"krnl device sync database v1"


def sync_key(device_root):
    extracted = hmac.digest(bytes(hashlib.sha256().digest_size), bytes.fromhex(device_root), "sha256")
    return hmac.digest(extracted, SYNC_KEY_LABEL + b"\x01", "sha256").hex()


class ProfileState:
    def __init__(self, probe, roots):
        self.probe = probe
        self.roots = roots

    def query(self, path, mode, key, timeout, *args):
        result = subprocess.run(
            [self.probe, mode, path, *args], input=key, text=True, capture_output=True, timeout=timeout, check=False,
        )
        if result.returncode:
            raise RuntimeError(f"{mode} profile probe exited {result.returncode}: {result.stderr.strip()}")
        return [line.split("\t") for line in result.stdout.splitlines()]

    def admitted_message(self, core, message_id, timeout):
        ((count,),) = self.query(core.db, "message", core._key, timeout, message_id)
        return int(count)

    def secret_counts(self, core, timeout):
        (row,) = self.query(core.db, "secrets", core._key, timeout)
        forms, rejected_fields, local_publications = map(int, row)
        return forms, rejected_fields, local_publications

    def sample(self, core, timeout):
        (app,) = self.query(core.db, "app", core._key, timeout)
        outbox, dirty, jobs, receipts = map(int, app)
        sync_path = core.db.with_suffix(".db.sync") / "sync.db"
        cursor, staged, *heads = self.query(sync_path, "sync", sync_key(self.roots[core.name]), timeout)
        return {
            "outbox": outbox,
            "sealed_through": int(cursor[1]),
            "dirty": dirty,
            "jobs": jobs,
            "receipts": receipts,
            "staged_bytes": int(staged[1]),
            "heads": sorted((route, int(seq), hash_, int(fork)) for _, seq, fork, route, hash_ in heads),
        }


def caught_up(states):
    return (
        bool(states[0]["heads"])
        and states[0]["heads"] == states[1]["heads"]
        and all(
            state["outbox"] == state["sealed_through"]
            and state["dirty"] == state["jobs"] == state["staged_bytes"] == 0 for state in states
        )
    )
