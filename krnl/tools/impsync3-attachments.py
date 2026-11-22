#!/usr/bin/env python3
"""Verify legacy repair when the archive's attachment metadata had no checksum."""

import argparse
import gzip
import json
from pathlib import Path
import runpy
import sys

sys.dont_write_bytecode = True
previous = runpy.run_path(str(Path(__file__).with_name("impsync2-acceptance.py")))
from support import H1, Run, attach_pair, control, eventually, opted_in, require


def without_checksums(source, target, storage_id):
    changed = set()
    with gzip.open(source, "rt") as original, gzip.open(target, "wt") as output:
        for text in original:
            line = json.loads(text)
            if line.get("id") == storage_id:
                if line["kind"] == "row" and line["table"] == "_storage":
                    line["doc"].pop("sha256", None)
                    changed.add("row")
                    text = json.dumps(line) + "\n"
                elif line["kind"] == "file":
                    line.pop("sha256", None)
                    changed.add("file")
                    text = json.dumps(line) + "\n"
            output.write(text)
    require(changed == {"row", "file"}, "the base export lacked both checksum records")


def checksum_case(run):
    fixture = previous["load"](run, "first")
    workspace = fixture["workspaceId"]
    archive = run.root / "original-no-checksum.jsonl.gz"
    without_checksums(run.args.fixtures / "legacy.jsonl.gz", archive, fixture["storageId"])
    fetch = previous["fetch_attachment"]

    with run.native() as harness:
        a, b = harness.a, harness.b
        previous["import_archives"](harness, a, run.args.legacy_importer, (archive, fixture), fresh_legacy=True)
        owner = a.rpc("query", "users:me")["_id"]
        eventually("the old imported file to be promoted and readable", lambda _: fetch(a, fixture["boardId"]),
                   harness.timeout, (H1["HarnessError"],))
        print("legacy importer accepted the checksum-free archive and A served its promoted bytes", flush=True)
        repair = control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))["repair"]
        require(repair["state"] == "verified" and not repair["alreadyVerified"], "legacy repair did not verify")
        require(control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))["repair"]["alreadyVerified"],
                "repair retry failed to preserve the verified archive")
        opted_in(harness, a)
        source = control(a, "create", workspaceId=workspace, deviceName="Legacy attachment source")
        attach_pair(harness, a, b, owner, source["status"]["personId"])
        eventually("B to download the exact legacy attachment bytes", lambda _: fetch(b, fixture["boardId"]),
                   harness.timeout, (H1["HarnessError"],))
        previous["caught_up"]((a, b), harness.timeout)
    return "repair verified against the original bytes and B downloaded the identical attachment"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("core", "legacy-importer", "fixtures", "scratch"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    args.findings = args.profile_probe = None
    run = Run("impsync3-no-checksum", args)
    with run.scratch():
        run.check("checksum-free legacy attachment", lambda: checksum_case(run))
    result, = run.checks
    print(f"{result['status'].upper()}: checksum-free legacy attachment: {result.get('detail', '')}", flush=True)
    print(f"Retained profiles in {run.root}", flush=True)
    return int(result["status"] != "pass")


if __name__ == "__main__":
    sys.exit(main())
