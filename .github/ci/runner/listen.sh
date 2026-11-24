#!/usr/bin/env bash
set -euo pipefail
cd /opt/actions-runner
# One job and then dispose of the entire writable disk, even when the job fails.
exec ./run.sh --once
