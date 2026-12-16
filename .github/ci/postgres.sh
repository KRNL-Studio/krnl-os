#!/usr/bin/env bash
# A private Postgres 17 server for one CI job. The password is a test fixture.
# The machine and data directory are discarded after the job, so durability syncs are off.
# The self-hosted guests have PostgreSQL 17 (runner/provision-guest.sh). GitHub's runners lack it, so
# `start` installs it from the PostgreSQL apt repository, as provision-guest.sh does, when absent.
set -euo pipefail

pg=/usr/lib/postgresql/17/bin
state="${RUNNER_TEMP:?}/atlas-postgres"

install_postgres() {
  local codename
  codename=$(. /etc/os-release && echo "$VERSION_CODENAME")
  sudo install -d /usr/share/keyrings /etc/postgresql-common
  curl -fsSL --retry 5 https://www.postgresql.org/media/keys/ACCC4CF8.asc |
    sudo tee /usr/share/keyrings/krnl-postgresql.asc > /dev/null
  printf 'deb [signed-by=/usr/share/keyrings/krnl-postgresql.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' \
    "$codename" | sudo tee /etc/apt/sources.list.d/krnl-postgresql.list > /dev/null
  # Only the binaries: no cluster of the package's own, and no server on port 5432.
  printf 'create_main_cluster = false\n' | sudo tee /etc/postgresql-common/createcluster.conf > /dev/null
  sudo apt-get update -q
  sudo DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y -q postgresql-17
}

case "${1:-}" in
  start)
    if [ ! -x "$pg/initdb" ]; then install_postgres; fi
    mkdir -m 700 "$state"
    printf 'postgres\n' > "$state/test-password"
    "$pg/initdb" --nosync --pgdata="$state/data" --username=postgres --auth-local=trust \
      --auth-host=scram-sha-256 --pwfile="$state/test-password"
    rm -- "$state/test-password"
    "$pg/pg_ctl" --pgdata="$state/data" --log="$state/server.log" \
      --options="-h 127.0.0.1 -p 54329 -k '$state' -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c checkpoint_timeout=30min -c max_wal_size=1GB" \
      --wait start
    "$pg/pg_isready" -h 127.0.0.1 -p 54329 -U postgres
    ;;
  stop)
    if [ -f "$state/data/postmaster.pid" ]; then
      "$pg/pg_ctl" --pgdata="$state/data" --wait --mode=fast stop
    fi
    ;;
  *)
    printf 'usage: %s start|stop\n' "$0" >&2
    exit 2
    ;;
esac
