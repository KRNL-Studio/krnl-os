#!/usr/bin/env bash
# A private Postgres 17 server in each Linux guest. The password is a test fixture.
# The guest and data directory are discarded after the job, so durability syncs are off.
set -euo pipefail

pg=/usr/lib/postgresql/17/bin
state="${RUNNER_TEMP:?}/atlas-postgres"
case "${1:-}" in
  start)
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
