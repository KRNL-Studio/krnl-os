#!/usr/bin/env python3
"""Verify old importer plans with a current production core and a plan-sensitive archive."""

import argparse
import gzip
import json
from pathlib import Path
import runpy
import sys

sys.dont_write_bytecode = True
previous = runpy.run_path(str(Path(__file__).with_name("impsync2-acceptance.py")))
from support import H1, Run, attach_pair, control, eventually, opted_in, require


def varied_archive(source, target, doc_id, url):
    changed = False
    with gzip.open(source, "rt") as original, gzip.open(target, "wt") as output:
        for text in original:
            line = json.loads(text)
            if line.get("kind") == "row" and line.get("table") == "docs" and line["id"] == doc_id:
                line["doc"]["sourceUrl"] = url
                text = json.dumps(line) + "\n"
                changed = True
            output.write(text)
    require(changed, "the base export is missing the page for the importer plan check")


def check_plan(run, plan):
    args = run.args
    fixture = previous["load"](run, "first")
    doc, workspace, storage = (fixture[name] for name in ("publicDoc", "workspaceId", "storageId"))
    incoming = f"http://os.krnl.studio/api/storage/blob?storageId={storage}"
    expected = f"atlas://file/{storage}" if plan == 2 else incoming
    archive = run.root / "plan-sensitive.jsonl.gz"
    original = args.fixtures / ("legacy.jsonl.gz" if plan == 1 else "first.jsonl.gz")
    varied_archive(original, archive, doc, incoming)
    importer = {1: args.legacy_importer, 2: args.plan2_importer, 3: args.importer}[plan]

    with run.native() as harness:
        a, b = harness.a, harness.b
        previous["import_archives"](harness, a, importer, (archive, fixture), fresh_legacy=plan == 1)
        owner = a.rpc("query", "users:me")["_id"]

        def source_url(core):
            page = core.rpc("query", "docs:get", {"docId": doc})
            return page["doc"].get("sourceUrl") if page else None

        require(source_url(a) == expected, f"plan {plan} did not materialize its expected URL")
        repair = control(a, "repair_import", workspaceId=workspace, archivePath=str(archive))["repair"]
        require(repair["state"] == "verified" and repair["alreadyVerified"] == (plan != 1),
                f"plan {plan} did not verify its original bytes correctly")
        require(source_url(a) == expected, f"verification rewrote plan {plan}'s stored document")
        opted_in(harness, a)
        created = control(a, "create", workspaceId=workspace, deviceName=f"Importer plan {plan}")
        attach_pair(harness, a, b, owner, created["status"]["personId"])
        eventually(f"plan {plan}'s stored URL to reach B", lambda _: source_url(b) == expected,
                   harness.timeout, (H1["HarnessError"],))
        previous["caught_up"]((a, b), harness.timeout)
    return f"verified and replicated plan {plan}'s own materialized URL"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("core", "importer", "plan2-importer", "legacy-importer", "fixtures", "scratch"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=150)
    args = parser.parse_args()
    args.findings = args.profile_probe = None
    failed = False
    for plan in (2, 1, 3):
        run = Run(f"impsync3-plan{plan}", args)
        with run.scratch():
            run.check(f"plan {plan}", lambda: check_plan(run, plan))
        result, = run.checks
        failed |= result["status"] != "pass"
        print(f"{result['status'].upper()}: plan {plan}: {result.get('detail', '')}", flush=True)
        print(f"Retained profiles in {run.root}", flush=True)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
