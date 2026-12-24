#!/usr/bin/env bash
# Set up KRNL OS on a fresh server, from a checkout of this repository (docs/vps-setup.md):
#
#   sudo krnl/deploy/vps/setup.sh --domain krnl.example.com
#
# It checks the server first and stops with what to install or change, before it writes anything. Then it
# makes the server's directory (/srv/krnl), writes a new database key and sign-in tokens there once (a
# second run keeps them), starts the workspace once with KRNL_INIT=1, waits for it to be ready, starts it
# again without KRNL_INIT, and starts Caddy for TLS.
#
# It runs the finished image of this checkout's release, so nothing is compiled here. It builds one only when
# asked (--build), when this server already runs one built here, or when the finished one cannot be fetched.
#
# Options:
#   --domain DOMAIN       The name browsers use, e.g. krnl.example.com. Its DNS must point here. Required
#   --dir DIR             Where the workspace and its settings live (/srv/krnl)
#   --image IMAGE         Run this image instead of the release's
#   --build               Build the image here, from this checkout. That needs Docker BuildKit and about
#                         5 GiB of memory, and takes a while. The finished image needs neither
#   --name NAME           The name the first sign-in token signs in as (Owner)
#   --no-caddy            Leave TLS to a proxy this server already has: it must send the domain on to
#                         127.0.0.1:8080 and keep the Host header
#   --port PORT           Public HTTPS port for --no-caddy (default 443). The core stays on 127.0.0.1:8080
#   --skip-memory-check   Build even with less than 5 GiB of memory and swap together. A server with too
#                         little can stop answering until it is restarted
#   -h, --help            This text
#
# What it never does: install packages, change the firewall, or print a secret. The secrets stay in
# DIR/krnl.env (mode 0600); keep a copy of the database key in a password manager, as a backup cannot be opened
# without it.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../../.." && pwd)

# The Rust build peaks at about 3.1 GB (krnl/Dockerfile.serve, CARGO_BUILD_JOBS=2). The system and Docker need
# room beside it. With less than this in memory and swap together the whole server can stop answering.
MIN_BUILD_KIB=$((5 * 1024 * 1024))
meminfo=${KRNL_SETUP_MEMINFO:-/proc/meminfo}
health_tries=${KRNL_SETUP_HEALTH_TRIES:-90}
health_wait=${KRNL_SETUP_HEALTH_WAIT:-2}

domain='' port='' dir=/srv/krnl image='' name=Owner caddy=1 memory_check=1 build=0
local_image=krnl-serve:local

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
fail() { printf 'setup: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

while [ $# -gt 0 ]; do
  case $1 in
    --domain) domain=${2:-}; shift 2 ;;
    --dir) dir=${2:-}; shift 2 ;;
    --image) image=${2:-}; shift 2 ;;
    --build) build=1; shift ;;
    --name) name=${2:-}; shift 2 ;;
    --no-caddy) caddy=0; shift ;;
    --port)
      port=${2:-}
      [ -n "$port" ] || fail "--port needs a number from 1 to 65535"
      shift 2 ;;
    --skip-memory-check) memory_check=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option $1 (see --help)" ;;
  esac
done

# ----- What was asked for -----

[ -n "$domain" ] || fail "--domain is required: the name browsers will use, e.g. --domain krnl.example.com"
case $domain in
  *://*) fail "--domain takes a name, not an address: --domain ${domain#*://}" ;;
esac
domain=${domain%.}
printf '%s' "$domain" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$' \
  || fail "--domain $domain is not a lowercase DNS name such as krnl.example.com"
valid_port() { [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )); }
origin=https://$domain
if [ -n "$port" ]; then
  [ "$caddy" = 0 ] || fail "--port needs --no-caddy. The bundled Caddy uses port 443"
  valid_port "$port" || fail "--port needs a number from 1 to 65535"
  [ "$port" = 443 ] || origin=$origin:$port
fi
[ "$build" = 0 ] || [ -z "$image" ] || fail "--build and --image cannot be used together"
[ -n "$dir" ] || fail "--dir must not be empty"
case $dir in /*) ;; *) fail "--dir must be an absolute path" ;; esac
printf '%s' "$name" | grep -Eq '^[A-Za-z0-9 ._-]{1,60}$' || fail "--name may hold letters, digits, spaces and . _ - only"

# ----- The server, before anything is written -----

# The image to run. A server that runs one built here keeps building: its checkout may be ahead of the release,
# and an older core must not open a newer workspace.
why_build=''
if [ -z "$image" ]; then
  version=$(sed -n 's/^version = "\([0-9][0-9A-Za-z.-]*\)"$/\1/p' "$repo/krnl/Cargo.toml" 2>/dev/null | head -n 1 || true)
  release=ghcr.io/krnl-studio/krnl-os-server:$version
  running=$(sed -n 's/^KRNL_IMAGE=//p' "$dir/.env" 2>/dev/null || true)
  if [ "$build" = 1 ]; then
    why_build="You asked for it with --build."
  elif [ "$running" = "$local_image" ]; then
    why_build="This server runs an image built here. To use the finished one, pass --image $release"
  elif [ -n "$version" ] && docker info >/dev/null 2>&1; then
    say "Fetching KRNL OS $version."
    if docker pull --quiet "$release" >/dev/null; then
      image=$release
    elif [ "${running%:*}" = "${release%:*}" ]; then
      # A download that fails once must not turn this server into one that compiles from now on.
      fail "$release could not be fetched. Nothing was changed, and the workspace is as it was. Try again, or pass --build to compile it here"
    else
      why_build="$release could not be fetched."
    fi
  fi
fi

problems=()
command -v docker >/dev/null 2>&1 || problems+=("Docker is not installed. On Ubuntu or Debian: sudo apt-get install -y docker.io docker-buildx docker-compose-v2")
if command -v docker >/dev/null 2>&1; then
  docker info >/dev/null 2>&1 \
    || problems+=("Docker is installed but this user cannot reach it. Run this script with sudo, or check that the Docker service is running (sudo systemctl start docker)")
  docker compose version >/dev/null 2>&1 \
    || problems+=("Docker Compose v2 is missing. On Ubuntu: sudo apt-get install -y docker-compose-v2 (with Docker's own packages: docker-compose-plugin)")
  if [ -z "$image" ]; then
    # Ubuntu's docker.io does not bring buildx with it, and without it `docker build` falls back to the
    # legacy builder, which stops at the Dockerfile's first RUN --mount ("requires BuildKit").
    docker buildx version >/dev/null 2>&1 \
      || problems+=("Docker BuildKit (buildx) is missing, and the image cannot be built without it. On Ubuntu: sudo apt-get install -y docker-buildx (with Docker's own packages: docker-buildx-plugin). Or build the image elsewhere and pass --image")
  fi
fi
command -v curl >/dev/null 2>&1 || problems+=("curl is missing, which this script uses to check the workspace is up: sudo apt-get install -y curl")
if [ -z "$image" ]; then
  [ -f "$repo/krnl/Dockerfile.serve" ] || problems+=("$repo is not a KRNL OS checkout (no krnl/Dockerfile.serve). Run the script from the repository, or pass --image")
  if [ "$memory_check" = 1 ]; then
    total=$(awk '/^(MemTotal|SwapTotal):/ { kib += $2 } END { print kib + 0 }' "$meminfo" 2>/dev/null || echo 0)
    if [ "${total:-0}" -lt "$MIN_BUILD_KIB" ]; then
      have=$(awk -v k="$total" 'BEGIN { printf "%.1f", k / 1048576 }')
      problems+=("${why_build:+$why_build }Building the image needs about 5 GiB of memory and swap together, and this server has $have GiB. Add swap first (sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile), build on another machine and pass --image, or pass --skip-memory-check to try anyway")
    fi
  fi
fi
if [ ${#problems[@]} -gt 0 ]; then
  printf 'setup: this server is not ready yet. Nothing was changed.\n' >&2
  for p in "${problems[@]}"; do printf '  - %s\n' "$p" >&2; done
  exit 1
fi

# ----- Settings and secrets, made once -----

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  fi
}

umask 077
mkdir -p "$dir/data"
chmod 0700 "$dir" "$dir/data"
env_file=$dir/krnl.env
if [ -f "$env_file" ]; then
  kept=$(sed -n 's/^KRNL_ALLOWED_HOSTS=//p' "$env_file")
  [ "$kept" = "$domain" ] \
    || fail "$env_file is for ${kept:-another domain}, not $domain. Edit KRNL_PUBLIC_ORIGIN and KRNL_ALLOWED_HOSTS there to move it, then run this again"
  # An owner may already have set a proxy port by hand. Keep it on updates.
  saved=$(sed -n 's/^KRNL_PUBLIC_ORIGIN=//p' "$env_file")
  if [[ $caddy = 0 && -z $port && $saved = "$origin:"* ]] && valid_port "${saved#"$origin:"}"; then
    origin=$saved
  fi
  [ "$saved" = "$origin" ] \
    || fail "KRNL_PUBLIC_ORIGIN in $env_file differs from $origin. Check the proxy and edit the setting first if the address has changed"
  say "Keeping the key and tokens already in $env_file."
else
  db_key=$(random_hex)
  sign_in=$(random_hex)
  admin=$(random_hex)
  for value in "$db_key" "$sign_in" "$admin"; do
    [ ${#value} -eq 64 ] || fail "could not make random keys"
  done
  tmp=$(mktemp "$dir/.krnl.env.XXXXXX")
  {
    printf '# KRNL OS settings and secrets, written by setup.sh. Mode 0600: keep it that way.\n'
    printf '# Keep KRNL_DB_KEY_HEX in a password manager too: no backup or export of this workspace opens without it.\n'
    printf 'KRNL_DB_KEY_HEX=%s\n' "$db_key"
    printf 'KRNL_PUBLIC_ORIGIN=%s\n' "$origin"
    printf 'KRNL_ALLOWED_HOSTS=%s\n' "$domain"
    printf '# Sign in at %s/auth/sign-in with this token, or add it in the desktop app (Add Remote Home).\n' "$origin"
    printf 'KRNL_AUTH_TOKENS='"'"'[{"token":"%s","id":"owner","name":"%s","admin":true}]'"'"'\n' "$sign_in" "$name"
    printf '# Opens /api/admin (the fence before a move). Not a sign-in.\n'
    printf 'KRNL_ADMIN_TOKEN=%s\n' "$admin"
  } >"$tmp"
  mv "$tmp" "$env_file"
  unset db_key sign_in admin
  say "Wrote a new database key and sign-in token to $env_file."
fi

image=${image:-$local_image}
cp "$here/compose.yaml" "$dir/compose.yaml"
cp "$here/Caddyfile" "$dir/Caddyfile"
chmod 0600 "$dir/compose.yaml" "$dir/Caddyfile"
printf 'KRNL_IMAGE=%s\nKRNL_DOMAIN=%s\n' "$image" "$domain" >"$dir/.env"

compose() { docker compose --project-directory "$dir" -f "$dir/compose.yaml" "$@"; }

# ----- The image -----

if [ "$image" = "$local_image" ]; then
  commit=$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)
  [ -z "$why_build" ] || say "$why_build"
  say "Building the image. This takes a while: the core is compiled here."
  DOCKER_BUILDKIT=1 docker build -f "$repo/krnl/Dockerfile.serve" -t "$image" \
    --build-arg "KRNL_BUILD_COMMIT=$commit" "$repo"
fi

# ----- Start -----

wait_ready() {
  local i answer
  for ((i = 0; i < health_tries; i++)); do
    answer=$(curl -fsS --max-time 2 http://127.0.0.1:8080/healthz 2>/dev/null || true)
    case $answer in *'"ready":true'*) return 0 ;; esac
    sleep "$health_wait"
  done
  printf 'setup: the workspace did not answer as ready. Its log:\n' >&2
  compose logs --tail 40 krnl >&2 || true
  exit 1
}

if [ -e "$dir/data/krnl.db" ]; then
  say "Starting the workspace already in $dir/data."
  compose up -d krnl
else
  # A hosted core makes a new database only when told to (KRNL_INIT), so a missing data directory never
  # starts as an empty workspace by mistake. Told once here, then started again without it.
  say "Starting a new workspace in $dir/data."
  KRNL_INIT=1 compose up -d krnl
  wait_ready
  compose up -d krnl
fi
wait_ready

if [ "$caddy" = 1 ]; then
  compose --profile caddy up -d caddy
fi

say ""
say "KRNL OS is running."
say "  Open:      $origin/auth/sign-in"
say "  Token:     KRNL_AUTH_TOKENS in $env_file (sudo grep KRNL_AUTH_TOKENS $env_file)"
say "  Desktop:   Add Remote Home, VPS, $origin, the same token"
say "  Back up:   KRNL_DB_KEY_HEX from $env_file into a password manager now"
if [ "$caddy" = 1 ]; then
  say "  TLS:       Caddy gets the certificate on the first visit. Ports 80 and 443 must be open, and"
  say "             $domain must point at this server"
fi
