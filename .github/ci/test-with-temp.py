#!/usr/bin/env python3
"""Keep one Cargo invocation's fixtures on the guest disk and release them before the next one."""
import os
import subprocess
import sys
from tempfile import TemporaryDirectory


with TemporaryDirectory(prefix="krnl-test.", dir="/var/tmp") as tmp:
    sys.exit(subprocess.call(sys.argv[1:], env=dict(os.environ, TMPDIR=tmp)))
