#!/usr/bin/env python3
"""Run or recover the two-leg production sync soak."""

import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).with_name("sync-acceptance")))
from soak_run import execute, prepare, stop
from soak_state import read


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--leg", choices=("local", "physical"))
    mode.add_argument("--resume", type=Path, metavar="FOLDER")
    mode.add_argument("--stop", type=Path, metavar="FOLDER")
    parser.add_argument("--out", type=Path, help="New evidence folder")
    parser.add_argument("--scratch", type=Path, help="Mac fixture profile parent")
    parser.add_argument("--findings", type=Path, help="Append failures here as they happen")
    parser.add_argument("--core", type=Path)
    parser.add_argument("--profile-probe", type=Path)
    parser.add_argument("--build-head", help="Full source commit of both cores")
    parser.add_argument("--rog-core", help="Copied production core in the remote soak lane")
    parser.add_argument("--rog-probe", help="Copied SQLCipher probe in the remote soak lane")
    parser.add_argument("--duration", type=float, default=86400)
    parser.add_argument("--interval", type=float, default=120)
    parser.add_argument("--timeout", type=float, default=120)
    parser.add_argument("--startup-timeout", type=float, default=150)
    parser.add_argument("--hold", type=float, default=4, help="Seconds to hold the disconnected read checks")
    args = parser.parse_args()
    try:
        if args.stop:
            pending = stop(args.stop.resolve(strict=True))
            if pending:
                print(f"Stop pending on {', '.join(pending)}. Retry when reachable.", file=sys.stderr)
            return int(bool(pending))
        if args.resume:
            root = args.resume.resolve(strict=True)
            config = read(root / "soak-config.json")
        else:
            if not all((args.out, args.scratch, args.core, args.profile_probe, args.build_head)):
                parser.error("--leg requires --out, --scratch, --core, --profile-probe and --build-head")
            if args.leg == "physical" and not (args.rog_core and args.rog_probe):
                parser.error("physical leg requires --rog-core and --rog-probe")
            for name in ("duration", "interval", "timeout", "startup_timeout", "hold"):
                if not 0 < getattr(args, name) < float("inf"):
                    parser.error(f"{name} must be finite and positive")
            root = args.out.resolve()
            config = prepare(root, args)
        summary = execute(root, config)
        print(root / "soak-summary.md", flush=True)
        return int(not summary["completed"] or not summary["cleanup_confirmed"]
                   or summary["cycles_failed"] > 0 or bool(summary["failures"]))
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Soak could not continue. {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
