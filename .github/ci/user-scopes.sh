#!/usr/bin/env bash
# Make sure this job's user has a systemd user manager, so `systemd-run --user --scope` works and the
# hub runner's [systemd] tests run (hub/tests/atlas-runner.test.ts; ATLAS_REQUIRE_SCOPES fails them
# otherwise). The self-hosted guests have one already (provision-guest.sh lingers the ci user), so
# there this only checks. On GitHub's runners the runner's user may have no login session: start its
# manager and its session bus, and hand the later steps their addresses through GITHUB_ENV.
set -euo pipefail

probe() { systemd-run --user --scope --quiet --collect -- true; }
if probe 2> /dev/null; then
  echo 'systemd user scopes work here'
  exit 0
fi

uid=$(id -u)
runtime="/run/user/$uid"
# The user's session bus, which systemd-run --user talks to.
dpkg -s dbus-user-session > /dev/null 2>&1 || { sudo apt-get -o DPkg::Lock::Timeout=300 update -q && sudo apt-get -o DPkg::Lock::Timeout=300 install -y -q dbus-user-session; }
sudo loginctl enable-linger "$(id -un)"
# Type=notify: this returns once the manager is up, with its sockets listening.
sudo systemctl start "user@$uid.service"
export XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus"
probe
{
  echo "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"
  echo "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"
} >> "${GITHUB_ENV:-/dev/null}"
echo "systemd user scopes work after starting user@$uid.service"
