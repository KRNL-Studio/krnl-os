#!/usr/bin/env python3
"""Run the section 6 KRNL sync release gate against isolated real cores."""

import argparse
import json
from pathlib import Path
import sys
import tempfile
import time

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from cases import CASES
from support import Blocked, Failure, Run


def publish(args, results):
    report = {
        "format": 1,
        "core": str(args.core),
        "seam_core": str(args.seam_core) if args.seam_core else None,
        "build_head": args.build_head,
        "complete": len(results) == len(set(args.case or CASES)),
        "counts": {state: sum(r["status"] == state for r in results) for state in ("pass", "fail", "blocked")},
        "cases": results,
    }
    with tempfile.NamedTemporaryFile(dir=args.out.parent, mode="w", encoding="utf-8", delete=False) as output:
        json.dump(report, output, indent=2)
        output.write("\n")
    Path(output.name).replace(args.out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-head", help="Production source commit for evidence and findings")
    parser.add_argument("--core", required=True, type=Path, help="Production krnl-serve binary")
    parser.add_argument("--seam-core", type=Path, help="Optional krnl-serve built with test-identities")
    parser.add_argument("--profile-probe", type=Path, help="Optional read-only SQLCipher fixture probe")
    parser.add_argument("--upgrade-probe", type=Path, help="Read-only SQLCipher probe for the fresh used-workspace matrix")
    parser.add_argument("--import-tool", type=Path, help="Production krnl-import binary")
    parser.add_argument("--import-fixture", type=Path, help="Directory containing hosted exports and their fixture IDs")
    parser.add_argument("--legacy-import-tool", type=Path, help="Pre-provenance importer for the legacy repair case")
    parser.add_argument("--older-core", type=Path, help="Optional manifest-v2 core for the incompatible welcome case")
    parser.add_argument("--scratch", required=True, type=Path, help="Directory in which to retain clean profiles")
    parser.add_argument("--out", required=True, type=Path, help="Write JSON results here")
    parser.add_argument("--parity-json", type=Path, help="Full single-device side-by-side comparison to gate")
    parser.add_argument("--findings", type=Path, help="Append reproduced product findings as they occur")
    parser.add_argument("--timeout", type=float, default=45, help="Deadline for an individual barrier")
    parser.add_argument("--soak-seconds", type=float, default=0, help="Run the local release soak for this many seconds")
    parser.add_argument("--soak-interval", type=float, default=120, help="Seconds between completed soak cycles")
    parser.add_argument("--direct-path-log", type=Path, action="append", help="Native framing trace from a physical direct run")
    parser.add_argument("--relay-path-log", type=Path, action="append", help="Native framing trace from a physical forced-relay run")
    parser.add_argument("--case", choices=CASES, action="append", help="Run only the named case (repeatable)")
    args = parser.parse_args()
    if not 0 < args.timeout < float("inf"):
        parser.error("--timeout must be finite and positive")
    if not 0 <= args.soak_seconds < float("inf") or not 0 < args.soak_interval < float("inf"):
        parser.error("soak seconds must be finite and nonnegative, with a positive finite interval")
    args.core = args.core.resolve(strict=True)
    if args.seam_core:
        args.seam_core = args.seam_core.resolve(strict=True)
    if args.profile_probe:
        args.profile_probe = args.profile_probe.resolve(strict=True)
    if args.upgrade_probe:
        if not args.build_head:
            parser.error("--upgrade-probe requires --build-head")
        args.upgrade_probe = args.upgrade_probe.resolve(strict=True)
    if bool(args.import_tool) != bool(args.import_fixture):
        parser.error("--import-tool and --import-fixture must be supplied together")
    if args.legacy_import_tool or args.older_core:
        if not args.import_tool:
            parser.error("--legacy-import-tool and --older-core require --import-tool and --import-fixture")
    if args.import_tool:
        args.import_tool = args.import_tool.resolve(strict=True)
        args.import_fixture = args.import_fixture.resolve(strict=True)
    if args.legacy_import_tool:
        args.legacy_import_tool = args.legacy_import_tool.resolve(strict=True)
    if args.older_core:
        args.older_core = args.older_core.resolve(strict=True)
    args.scratch = args.scratch.resolve()
    args.scratch.mkdir(parents=True, exist_ok=True)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.findings:
        args.findings.parent.mkdir(parents=True, exist_ok=True)
    selected = args.case or CASES
    results = []
    for name, case in CASES.items():
        if name not in selected:
            continue
        run = Run(name, args)
        started = time.monotonic()
        with run.scratch():
            try:
                case(run)
                if not run.checks:
                    raise Failure("case made no assertions")
            except Blocked as error:
                run.record("prerequisite", "blocked", str(error))
            except Exception as error:
                run.record("execution", "fail", run.describe(error))
        state = "pass"
        for candidate in ("fail", "blocked"):
            if any(check["status"] == candidate for check in run.checks):
                state = candidate
                break
        results.append({
            "case": name,
            "status": state,
            "elapsed_seconds": round(time.monotonic() - started, 3),
            "scratch": str(run.root),
            "checks": run.checks,
        })
        publish(args, results)
        details = "; ".join(check["detail"] for check in run.checks if check["status"] == state and check.get("detail"))
        print(f"{state.upper():7} {name}" + (f" · {details}" if details else ""), flush=True)

    return int(any(result["status"] != "pass" for result in results))


if __name__ == "__main__":
    sys.exit(main())
